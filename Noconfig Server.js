/**
 * Blockbuster Studio Pro — Servidor Multiplayer Cooperativo para NoConfig
 * Como publicar em https://noconfig.app/new:
 *   1. Crie um app Node.js / Express em https://noconfig.app/new
 *   2. Substitua package.json pelo noconfig_package.json
 *   3. Substitua server.js por este arquivo
 *   4. (Opcional) No painel Secrets (.env), defina STUDIO_API_KEY=<sua_chave>
 *      para exigir a chave no cabeçalho x-studio-key.
 *   5. Copie o endereço HTTPS gerado (ex: https://seu-app.noconfig.online)
 *      e cole na seção MULTIPLAYER das Configurações do Blockbuster.
 *
 * Observação sobre plano Free do NoConfig:
 *   - Apps Free dormem após 5 min sem requisições e acordam na próxima chamada (~1s).
 *   - Os dados em .data/state.json sobrevivem ao sono/reinício.
 */

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const STUDIO_API_KEY = process.env.STUDIO_API_KEY || "";

// Limites & TTLs
const PRESENCE_TTL_MS = 35 * 1000;   // Expira se sem heartbeat por 35s
const INVITE_TTL_MS = 60 * 1000;     // Convite expira em 60s
const TRANSFER_TTL_MS = 5 * 60 * 1000; // Transferências incompletas expiram em 5m
const MAX_OPS_PER_ROOM = 500;
const MAX_CHUNK_BYTES = 180 * 1024;  // ~180 KB por chunk (cliente usa 60 KB)

app.use(express.json({ limit: "2mb" }));

// Middleware opcional de chave de API (sem credenciais hardcoded no cliente)
app.use((req, res, next) => {
  if (req.path === "/health" || req.path === "/") return next();
  if (STUDIO_API_KEY) {
    const provided = req.headers["x-studio-key"] || "";
    if (provided !== STUDIO_API_KEY) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }
  }
  next();
});

// Estado persistente leve em .data/ (não guarda caminhos privados de Morphs)
const DATA_DIR = path.join(__dirname, ".data");
const STATE_FILE = path.join(DATA_DIR, "state.json");

let state = {
  presence: {},  // sessionId -> { sessionId, userId, username, displayName, placeId, jobId, version, status, roomId, lastSeen }
  invites: {},   // inviteId -> { inviteId, fromSessionId, toSessionId, placeId, jobId, fromUserId, fromUsername, fromDisplayName, createdAt, expiresAt, status, roomId }
  rooms: {},     // roomId -> { roomId, token, placeId, jobId, hostSessionId, guestSessionId, createdAt, revision, ops: [], seenOpIds: [], recLock: null }
  transfers: {}  // transferId -> { transferId, roomId, kind, opName, fromSessionId, fromName, totalChunks, totalBytes, checksum, baseRev, status, chunks: {}, receivedBytes, createdAt, updatedAt, ack }
};

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (_) {}
}

function loadMetaState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      if (raw && typeof raw === "object") {
        state.presence = raw.presence || {};
        state.invites = raw.invites || {};
        state.rooms = raw.rooms || {};
      }
    }
  } catch (_) {}
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      ensureDataDir();
      // Persiste apenas metadados (chunks grandes ficam apenas em memória)
      fs.writeFileSync(
        STATE_FILE,
        JSON.stringify({
          presence: state.presence,
          invites: state.invites,
          rooms: state.rooms
        })
      );
    } catch (_) {}
  }, 1500);
}

ensureDataDir();
loadMetaState();

function now() {
  return Date.now();
}

function randomId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function gc() {
  const t = now();
  let dirty = false;

  for (const [sid, p] of Object.entries(state.presence)) {
    if (!p || t - (p.lastSeen || 0) > PRESENCE_TTL_MS) {
      delete state.presence[sid];
      dirty = true;
      // Invalida convites envolvendo sessão expirada
      for (const [iid, inv] of Object.entries(state.invites)) {
        if (inv.fromSessionId === sid || inv.toSessionId === sid) {
          if (inv.status === "pending") inv.status = "expired";
        }
      }
    }
  }

  for (const [iid, inv] of Object.entries(state.invites)) {
    if (!inv || (inv.status === "pending" && t > inv.expiresAt) || t - (inv.createdAt || 0) > 10 * 60 * 1000) {
      delete state.invites[iid];
      dirty = true;
    }
  }

  for (const [tid, tr] of Object.entries(state.transfers)) {
    if (!tr || t - (tr.updatedAt || tr.createdAt || 0) > TRANSFER_TTL_MS) {
      const room = tr && state.rooms[tr.roomId];
      if (room && room.recLock && room.recLock.transferId === tid) {
        room.recLock = null;
      }
      delete state.transfers[tid];
    }
  }

  for (const [rid, room] of Object.entries(state.rooms)) {
    const hostAlive = Boolean(state.presence[room.hostSessionId]);
    const guestAlive = Boolean(state.presence[room.guestSessionId]);
    if (!hostAlive && !guestAlive && t - (room.createdAt || 0) > 10 * 60 * 1000) {
      delete state.rooms[rid];
      dirty = true;
    }
  }

  if (dirty) scheduleSave();
}

setInterval(gc, 10000);

function verifyRoomAccess(req, res) {
  const room = state.rooms[req.params.roomId];
  if (!room) {
    res.status(404).json({ ok: false, error: "room_not_found" });
    return null;
  }
  const sessionId = (req.body && req.body.sessionId) || req.query.sessionId || req.headers["x-session-id"] || "";
  const token = req.headers["x-room-token"] || req.query.token || (req.body && req.body.token) || "";
  if (sessionId !== room.hostSessionId && sessionId !== room.guestSessionId) {
    res.status(403).json({ ok: false, error: "not_a_room_member" });
    return null;
  }
  if (room.token && token && token !== room.token) {
    res.status(403).json({ ok: false, error: "invalid_room_token" });
    return null;
  }
  return room;
}

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "Blockbuster Studio Pro Multiplayer (NoConfig)",
    version: "4.10",
    activePresence: Object.keys(state.presence).length,
    activeRooms: Object.keys(state.rooms).length
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    protocol: 1,
    compatibleVersion: "4.10",
    serverTime: now()
  });
});

// ---------------- PRESENÇA ----------------
app.post("/api/presence", (req, res) => {
  const b = req.body || {};
  const sessionId = String(b.sessionId || "").trim();
  const userId = Number(b.userId || 0);
  const placeId = String(b.placeId || "").trim();
  const jobId = String(b.jobId || "").trim();
  const version = String(b.version || "").trim();

  if (!sessionId || !userId || !placeId || !jobId || !version) {
    return res.status(400).json({ ok: false, error: "missing_presence_fields" });
  }

  // Remove sessões antigas duplicadas do mesmo usuário no mesmo servidor
  for (const [sid, p] of Object.entries(state.presence)) {
    if (sid !== sessionId && p.userId === userId && p.placeId === placeId && p.jobId === jobId) {
      delete state.presence[sid];
    }
  }

  const prev = state.presence[sessionId];
  state.presence[sessionId] = {
    sessionId,
    userId,
    username: String(b.username || "Player").slice(0, 64),
    displayName: String(b.displayName || b.username || "Player").slice(0, 64),
    placeId,
    jobId,
    version,
    status: String(b.status || "available"),
    roomId: b.roomId !== undefined ? b.roomId : (prev ? prev.roomId : null),
    lastSeen: now()
  };

  scheduleSave();
  res.json({ ok: true, serverTime: now(), ttlMs: PRESENCE_TTL_MS });
});

app.delete("/api/presence/:sessionId", (req, res) => {
  const sid = String(req.params.sessionId || "");
  const p = state.presence[sid];
  if (p && p.roomId && state.rooms[p.roomId]) {
    const room = state.rooms[p.roomId];
    room.closedBy = sid;
    room.closedAt = now();
    room.recLock = null;
  }
  delete state.presence[sid];
  for (const [iid, inv] of Object.entries(state.invites)) {
    if (inv.fromSessionId === sid || inv.toSessionId === sid) {
      delete state.invites[iid];
    }
  }
  scheduleSave();
  res.json({ ok: true });
});

app.get("/api/presence", (req, res) => {
  gc();
  const placeId = String(req.query.placeId || "").trim();
  const jobId = String(req.query.jobId || "").trim();
  const version = String(req.query.version || "").trim();
  const excludeSessionId = String(req.query.excludeSessionId || "").trim();

  if (!placeId || !jobId) {
    return res.status(400).json({ ok: false, error: "missing_server_id" });
  }

  const peers = [];
  for (const p of Object.values(state.presence)) {
    if (p.sessionId === excludeSessionId) continue;
    if (p.placeId !== placeId || p.jobId !== jobId) continue;
    if (version && p.version !== version) continue;
    if (p.status !== "available" || p.roomId) continue;
    peers.push({
      sessionId: p.sessionId,
      userId: p.userId,
      username: p.username,
      displayName: p.displayName,
      version: p.version,
      status: p.status,
      lastSeen: p.lastSeen
    });
  }
  res.json({ ok: true, peers, serverTime: now() });
});

// ---------------- CONVITES ----------------
app.post("/api/invites", (req, res) => {
  gc();
  const b = req.body || {};
  const fromSessionId = String(b.fromSessionId || "");
  const toSessionId = String(b.toSessionId || "");

  if (!fromSessionId || !toSessionId) {
    return res.status(400).json({ ok: false, error: "missing_sessions" });
  }
  if (fromSessionId === toSessionId) {
    return res.status(400).json({ ok: false, error: "cannot_invite_self" });
  }

  const fromP = state.presence[fromSessionId];
  const toP = state.presence[toSessionId];
  if (!fromP || !toP) {
    return res.status(404).json({ ok: false, error: "peer_offline" });
  }
  if (fromP.placeId !== toP.placeId || fromP.jobId !== toP.jobId) {
    return res.status(400).json({ ok: false, error: "different_server" });
  }
  if (fromP.version !== toP.version) {
    return res.status(400).json({ ok: false, error: "version_mismatch" });
  }
  if (fromP.roomId || toP.roomId) {
    return res.status(409).json({ ok: false, error: "already_paired" });
  }

  // Impede convites duplicados
  for (const inv of Object.values(state.invites)) {
    if (
      inv.status === "pending" &&
      inv.fromSessionId === fromSessionId &&
      inv.toSessionId === toSessionId
    ) {
      return res.json({ ok: true, invite: inv, duplicate: true });
    }
  }

  const inviteId = randomId("inv");
  const invite = {
    inviteId,
    fromSessionId,
    toSessionId,
    placeId: fromP.placeId,
    jobId: fromP.jobId,
    fromUserId: fromP.userId,
    fromUsername: fromP.username,
    fromDisplayName: fromP.displayName,
    toUsername: toP.username,
    createdAt: now(),
    expiresAt: now() + INVITE_TTL_MS,
    status: "pending",
    roomId: null,
    roomToken: null
  };
  state.invites[inviteId] = invite;
  scheduleSave();
  res.json({ ok: true, invite });
});

app.get("/api/invites", (req, res) => {
  gc();
  const sessionId = String(req.query.sessionId || "");
  if (!sessionId) return res.status(400).json({ ok: false, error: "missing_sessionId" });

  const incoming = [];
  const outgoing = [];
  for (const inv of Object.values(state.invites)) {
    if (inv.toSessionId === sessionId && inv.status === "pending") {
      incoming.push(inv);
    } else if (inv.fromSessionId === sessionId) {
      outgoing.push(inv);
    }
  }
  res.json({ ok: true, incoming, outgoing, serverTime: now() });
});

app.post("/api/invites/:inviteId/respond", (req, res) => {
  gc();
  const inv = state.invites[req.params.inviteId];
  const b = req.body || {};
  const sessionId = String(b.sessionId || "");
  const accept = Boolean(b.accept);

  if (!inv) return res.status(404).json({ ok: false, error: "invite_not_found" });
  if (inv.toSessionId !== sessionId) return res.status(403).json({ ok: false, error: "not_recipient" });
  if (inv.status !== "pending") return res.status(409).json({ ok: false, error: "invite_not_pending", status: inv.status });

  const fromP = state.presence[inv.fromSessionId];
  const toP = state.presence[inv.toSessionId];
  if (!fromP || !toP) {
    inv.status = "expired";
    scheduleSave();
    return res.status(410).json({ ok: false, error: "peer_offline" });
  }
  if (!accept) {
    inv.status = "declined";
    scheduleSave();
    return res.json({ ok: true, status: "declined" });
  }
  if (fromP.roomId || toP.roomId) {
    inv.status = "expired";
    scheduleSave();
    return res.status(409).json({ ok: false, error: "already_paired" });
  }

  const roomId = randomId("room");
  const roomToken = crypto.randomBytes(16).toString("hex");
  const room = {
    roomId,
    token: roomToken,
    placeId: inv.placeId,
    jobId: inv.jobId,
    hostSessionId: inv.fromSessionId, // Quem convidou fornece a cena inicial
    guestSessionId: inv.toSessionId,
    hostUsername: fromP.username,
    hostDisplayName: fromP.displayName,
    hostUserId: fromP.userId,
    guestUsername: toP.username,
    guestDisplayName: toP.displayName,
    guestUserId: toP.userId,
    createdAt: now(),
    revision: 0,
    ops: [],
    seenOpIds: [],
    recLock: null,
    closedBy: null
  };
  state.rooms[roomId] = room;
  fromP.status = "paired";
  fromP.roomId = roomId;
  toP.status = "paired";
  toP.roomId = roomId;
  inv.status = "accepted";
  inv.roomId = roomId;
  inv.roomToken = roomToken;

  scheduleSave();
  res.json({
    ok: true,
    status: "accepted",
    roomId,
    roomToken,
    role: "guest",
    peer: {
      sessionId: fromP.sessionId,
      userId: fromP.userId,
      username: fromP.username,
      displayName: fromP.displayName
    }
  });
});

// ---------------- SALAS & OPERAÇÕES ----------------
app.get("/api/rooms/:roomId/state", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  res.json({
    ok: true,
    roomId: room.roomId,
    revision: room.revision,
    hostSessionId: room.hostSessionId,
    guestSessionId: room.guestSessionId,
    recLock: room.recLock,
    closedBy: room.closedBy,
    hostAlive: Boolean(state.presence[room.hostSessionId]),
    guestAlive: Boolean(state.presence[room.guestSessionId]),
    serverTime: now()
  });
});

app.post("/api/rooms/:roomId/leave", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const sessionId = String((req.body && req.body.sessionId) || "");
  room.closedBy = sessionId;
  room.closedAt = now();
  room.recLock = null;
  if (state.presence[room.hostSessionId]) {
    state.presence[room.hostSessionId].roomId = null;
    state.presence[room.hostSessionId].status = "available";
  }
  if (state.presence[room.guestSessionId]) {
    state.presence[room.guestSessionId].roomId = null;
    state.presence[room.guestSessionId].status = "available";
  }
  scheduleSave();
  res.json({ ok: true });
});

app.post("/api/rooms/:roomId/ops", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const b = req.body || {};
  const opId = String(b.opId || "");
  const sessionId = String(b.sessionId || "");
  const opType = String(b.type || "");
  if (!opId || !opType) {
    return res.status(400).json({ ok: false, error: "invalid_op" });
  }
  if (room.seenOpIds.includes(opId)) {
    return res.json({ ok: true, duplicate: true, revision: room.revision });
  }

  room.revision += 1;
  const op = {
    opId,
    roomId: room.roomId,
    fromSessionId: sessionId,
    revision: room.revision,
    baseRev: Number(b.baseRev || 0),
    type: opType,
    data: b.data || {},
    ts: now()
  };
  room.ops.push(op);
  room.seenOpIds.push(opId);
  if (room.ops.length > MAX_OPS_PER_ROOM) {
    room.ops.splice(0, room.ops.length - MAX_OPS_PER_ROOM);
  }
  if (room.seenOpIds.length > MAX_OPS_PER_ROOM * 2) {
    room.seenOpIds.splice(0, room.seenOpIds.length - MAX_OPS_PER_ROOM * 2);
  }

  scheduleSave();
  res.json({ ok: true, revision: room.revision });
});

app.get("/api/rooms/:roomId/ops", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const sinceRev = Number(req.query.sinceRev || 0);
  const excludeSessionId = String(req.query.excludeSessionId || "");
  const ops = room.ops.filter((op) => op.revision > sinceRev && op.fromSessionId !== excludeSessionId);
  res.json({
    ok: true,
    revision: room.revision,
    ops,
    recLock: room.recLock,
    closedBy: room.closedBy,
    hostAlive: Boolean(state.presence[room.hostSessionId]),
    guestAlive: Boolean(state.presence[room.guestSessionId]),
    serverTime: now()
  });
});

// ---------------- BLOQUEIO DE GRAVAÇÃO ----------------
app.post("/api/rooms/:roomId/lock", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const b = req.body || {};
  const sessionId = String(b.sessionId || "");
  const action = String(b.action || "");
  const transferId = String(b.transferId || "");
  const reason = String(b.reason || "Sincronização em andamento");

  if (action === "acquire") {
    if (room.recLock && room.recLock.sessionId !== sessionId && now() - room.recLock.at < TRANSFER_TTL_MS) {
      return res.status(409).json({ ok: false, error: "locked", recLock: room.recLock });
    }
    room.recLock = { sessionId, transferId, reason, at: now() };
    scheduleSave();
    return res.json({ ok: true, recLock: room.recLock });
  } else if (action === "release") {
    if (!room.recLock || room.recLock.sessionId === sessionId || room.recLock.transferId === transferId) {
      room.recLock = null;
      scheduleSave();
    }
    return res.json({ ok: true, recLock: room.recLock });
  }
  res.status(400).json({ ok: false, error: "invalid_action" });
});

// ---------------- TRANSFERÊNCIAS SEGMENTADAS ----------------
app.post("/api/rooms/:roomId/transfers/start", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const b = req.body || {};
  const transferId = String(b.transferId || randomId("tr"));
  const totalChunks = Math.max(1, Number(b.totalChunks || 1));
  const totalBytes = Math.max(0, Number(b.totalBytes || 0));

  const tr = {
    transferId,
    roomId: room.roomId,
    kind: String(b.kind || "scene_snapshot"),
    opName: String(b.opName || "SINCRONIZANDO DADOS"),
    fromSessionId: String(b.sessionId || ""),
    fromName: String(b.fromName || "Parceiro"),
    actorUid: b.actorUid || null,
    objectUid: b.objectUid || null,
    totalChunks,
    totalBytes,
    checksum: String(b.checksum || ""),
    baseRev: Number(room.revision || 0),
    status: "uploading",
    chunks: {},
    receivedChunks: 0,
    receivedBytes: 0,
    createdAt: now(),
    updatedAt: now(),
    ack: null
  };
  state.transfers[transferId] = tr;

  // Bloqueia gravações nos dois lados até confirmação
  room.recLock = {
    sessionId: tr.fromSessionId,
    transferId,
    reason: tr.opName,
    at: now()
  };

  res.json({
    ok: true,
    transferId,
    totalChunks: tr.totalChunks,
    totalBytes: tr.totalBytes,
    recLock: room.recLock
  });
});

app.post("/api/rooms/:roomId/transfers/:transferId/chunk", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const tr = state.transfers[req.params.transferId];
  if (!tr || tr.roomId !== room.roomId) {
    return res.status(404).json({ ok: false, error: "transfer_not_found" });
  }
  const b = req.body || {};
  const seq = Number(b.sequence || 0);
  const payload = typeof b.payload === "string" ? b.payload : "";
  if (seq < 1 || seq > tr.totalChunks) {
    return res.status(400).json({ ok: false, error: "invalid_sequence" });
  }
  if (Buffer.byteLength(payload, "utf8") > MAX_CHUNK_BYTES) {
    return res.status(413).json({ ok: false, error: "chunk_too_large" });
  }

  if (tr.chunks[seq] === undefined) {
    tr.receivedChunks += 1;
    tr.receivedBytes += Buffer.byteLength(payload, "utf8");
  }
  tr.chunks[seq] = payload;
  tr.updatedAt = now();
  if (tr.receivedChunks >= tr.totalChunks) {
    tr.status = "ready";
  }

  res.json({
    ok: true,
    transferId: tr.transferId,
    sequence: seq,
    receivedChunks: tr.receivedChunks,
    totalChunks: tr.totalChunks,
    receivedBytes: tr.receivedBytes,
    status: tr.status
  });
});

app.get("/api/rooms/:roomId/transfers", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const list = [];
  for (const tr of Object.values(state.transfers)) {
    if (tr.roomId !== room.roomId) continue;
    list.push({
      transferId: tr.transferId,
      kind: tr.kind,
      opName: tr.opName,
      fromSessionId: tr.fromSessionId,
      fromName: tr.fromName,
      actorUid: tr.actorUid,
      objectUid: tr.objectUid,
      totalChunks: tr.totalChunks,
      totalBytes: tr.totalBytes,
      checksum: tr.checksum,
      receivedChunks: tr.receivedChunks,
      receivedBytes: tr.receivedBytes,
      status: tr.status,
      ack: tr.ack
    });
  }
  res.json({ ok: true, transfers: list, recLock: room.recLock });
});

app.get("/api/rooms/:roomId/transfers/:transferId/chunk/:sequence", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const tr = state.transfers[req.params.transferId];
  if (!tr || tr.roomId !== room.roomId) {
    return res.status(404).json({ ok: false, error: "transfer_not_found" });
  }
  const seq = Number(req.params.sequence || 0);
  const payload = tr.chunks[seq];
  if (payload === undefined) {
    return res.status(404).json({ ok: false, error: "chunk_missing" });
  }
  res.json({ ok: true, sequence: seq, payload, totalChunks: tr.totalChunks });
});

app.post("/api/rooms/:roomId/transfers/:transferId/ack", (req, res) => {
  const room = verifyRoomAccess(req, res);
  if (!room) return;
  const tr = state.transfers[req.params.transferId];
  if (!tr || tr.roomId !== room.roomId) {
    return res.status(404).json({ ok: false, error: "transfer_not_found" });
  }
  const b = req.body || {};
  const status = String(b.status || "applied");
  tr.status = status;
  tr.updatedAt = now();
  tr.ack = {
    sessionId: String(b.sessionId || ""),
    status,
    error: b.error || null,
    at: now()
  };
  if (status === "applied" || status === "failed" || status === "cancelled") {
    tr.chunks = {}; // Libera RAM imediatamente
    if (room.recLock && room.recLock.transferId === tr.transferId) {
      room.recLock = null;
    }
    if (status === "applied") {
      room.revision += 1;
    }
  }
  scheduleSave();
  res.json({ ok: true, status: tr.status, revision: room.revision, recLock: room.recLock });
});

app.listen(PORT, () => {
  console.log(`Blockbuster Studio Pro Multiplayer server running on port ${PORT}`);
});