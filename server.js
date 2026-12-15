// Blockbuster Studio Pro — Multiplayer Relay Server for Render (v26: Smart Delta Sync + Live Partner Progress)
// Deploy on Render: Web Service -> Node -> Build Command: (leave empty) -> Start Command: node server.js

const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB per request (chunks are ~60KB)
const PRESENCE_TTL_MS = 25 * 1000;
const REQUEST_TTL_MS = 60 * 1000;
const ROOM_TTL_MS = 45 * 60 * 1000;
const MAX_REVISIONS_PER_ROOM = 30;

const users = new Map();        // userId -> { userId, username, displayName, placeId, jobId, lastSeen, roomId }
const pairRequests = new Map(); // reqId -> { id, fromUserId, fromUsername, fromDisplayName, toUserId, jobId, placeId, createdAt }
const rooms = new Map();        // roomId -> room object

function nowMs() { return Date.now(); }
function genId(prefix) { return prefix + "_" + crypto.randomBytes(6).toString("hex"); }

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function cleanupStale() {
  const t = nowMs();
  for (const [uid, u] of users.entries()) {
    if (t - u.lastSeen > PRESENCE_TTL_MS * 3) users.delete(uid);
  }
  for (const [rid, r] of pairRequests.entries()) {
    if (t - r.createdAt > REQUEST_TTL_MS) pairRequests.delete(rid);
  }
  for (const [roomId, rm] of rooms.entries()) {
    if (t - rm.updatedAt > ROOM_TTL_MS || rm.members.size === 0) rooms.delete(roomId);
  }
}
setInterval(cleanupStale, 15000);

function getPartnerInfo(room, myUserId) {
  for (const [uid, info] of room.members.entries()) {
    if (String(uid) !== String(myUserId)) {
      const live = users.get(String(uid));
      const online = !!(live && (nowMs() - live.lastSeen <= PRESENCE_TTL_MS));
      return { userId: String(uid), username: info.username, displayName: info.displayName, online };
    }
  }
  return null;
}

function pruneRevisions(rm) {
  if (rm.revisions.size <= MAX_REVISIONS_PER_ROOM) return;
  const keys = Array.from(rm.revisions.keys()).sort((a, b) => a - b);
  while (keys.length > MAX_REVISIONS_PER_ROOM) {
    const oldest = keys.shift();
    rm.revisions.delete(oldest);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = parsedUrl.pathname;

  try {
    // 1. Health check (GET e HEAD — compatível com UptimeRobot e cron-job.org)
    if ((req.method === "GET" || req.method === "HEAD") && (path === "/" || path === "/health")) {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*"
        });
        return res.end();
      }
      return sendJson(res, 200, {
        ok: true,
        service: "Blockbuster Studio Pro Multiplayer Relay (v26 Delta Sync)",
        onlineUsers: users.size,
        activeRooms: rooms.size
      });
    }

    // 2. Presence heartbeat
    if (req.method === "POST" && path === "/api/presence") {
      const body = await readJsonBody(req);
      const userId = String(body.userId || "");
      if (!userId) return sendJson(res, 400, { ok: false, error: "userId required" });

      const existing = users.get(userId);
      const userRec = {
        userId,
        username: String(body.username || "Player"),
        displayName: String(body.displayName || body.username || "Player"),
        placeId: String(body.placeId || ""),
        jobId: String(body.jobId || ""),
        lastSeen: nowMs(),
        roomId: existing ? existing.roomId : null
      };
      if (userRec.roomId && !rooms.has(userRec.roomId)) userRec.roomId = null;
      users.set(userId, userRec);

      const pending = [];
      const t = nowMs();
      for (const r of pairRequests.values()) {
        if (String(r.toUserId) === userId && (t - r.createdAt <= REQUEST_TTL_MS)) {
          pending.push({
            id: r.id,
            fromUserId: r.fromUserId,
            fromUsername: r.fromUsername,
            fromDisplayName: r.fromDisplayName
          });
        }
      }

      let roomSummary = null;
      if (userRec.roomId) {
        const rm = rooms.get(userRec.roomId);
        if (rm) {
          const partner = getPartnerInfo(rm, userId);
          roomSummary = {
            roomId: rm.id,
            partnerName: partner ? partner.displayName : "Parceiro",
            partnerUsername: partner ? partner.username : "",
            partnerOnline: partner ? partner.online : false,
            sceneRev: rm.sceneRev
          };
        }
      }

      return sendJson(res, 200, { ok: true, pendingRequests: pending, room: roomSummary });
    }

    // 3. List peers in same Roblox server
    if (req.method === "GET" && path === "/api/peers") {
      const myUserId = String(parsedUrl.searchParams.get("userId") || "");
      const jobId = String(parsedUrl.searchParams.get("jobId") || "");
      const placeId = String(parsedUrl.searchParams.get("placeId") || "");
      const t = nowMs();
      const peers = [];
      for (const u of users.values()) {
        if (u.userId === myUserId) continue;
        if (t - u.lastSeen > PRESENCE_TTL_MS) continue;
        if (jobId && u.jobId !== jobId) continue;
        if (placeId && u.placeId !== placeId) continue;
        peers.push({
          userId: u.userId,
          username: u.username,
          displayName: u.displayName,
          inRoom: !!u.roomId
        });
      }
      return sendJson(res, 200, { ok: true, peers });
    }

    // 4. Send pairing request
    if (req.method === "POST" && path === "/api/pair/request") {
      const body = await readJsonBody(req);
      const fromUserId = String(body.fromUserId || "");
      const toUserId = String(body.toUserId || "");
      if (!fromUserId || !toUserId || fromUserId === toUserId) {
        return sendJson(res, 400, { ok: false, error: "Invalid user IDs" });
      }
      for (const [rid, r] of pairRequests.entries()) {
        if (r.fromUserId === fromUserId && r.toUserId === toUserId) pairRequests.delete(rid);
      }
      const id = genId("req");
      pairRequests.set(id, {
        id,
        fromUserId,
        fromUsername: String(body.fromUsername || "Player"),
        fromDisplayName: String(body.fromDisplayName || body.fromUsername || "Player"),
        toUserId,
        jobId: String(body.jobId || ""),
        placeId: String(body.placeId || ""),
        createdAt: nowMs()
      });
      return sendJson(res, 200, { ok: true, requestId: id });
    }

    // 5. Respond to pairing request
    if (req.method === "POST" && path === "/api/pair/respond") {
      const body = await readJsonBody(req);
      const reqId = String(body.requestId || "");
      const userId = String(body.userId || "");
      const accept = body.accept === true;
      const pr = pairRequests.get(reqId);
      if (!pr || pr.toUserId !== userId) {
        return sendJson(res, 404, { ok: false, error: "Pedido expirado ou não encontrado" });
      }
      pairRequests.delete(reqId);
      if (!accept) return sendJson(res, 200, { ok: true, accepted: false });

      const fromU = users.get(pr.fromUserId) || { userId: pr.fromUserId, username: pr.fromUsername, displayName: pr.fromDisplayName };
      const toU = users.get(pr.toUserId) || { userId: pr.toUserId, username: String(body.username || "Player"), displayName: String(body.displayName || "Player") };

      for (const u of [fromU, toU]) {
        if (u.roomId && rooms.has(u.roomId)) rooms.get(u.roomId).members.delete(u.userId);
      }

      const roomId = genId("room");
      const room = {
        id: roomId,
        members: new Map([
          [fromU.userId, { userId: fromU.userId, username: fromU.username, displayName: fromU.displayName }],
          [toU.userId, { userId: toU.userId, username: toU.username, displayName: toU.displayName }]
        ]),
        sceneRev: 0,
        sceneAuthor: null,
        sceneAuthorName: "",
        sceneHash: "",
        sceneLabel: "",
        revisions: new Map(), // rev -> { rev, mode, baseRev, chunks, totalChunks, totalBytes, author, authorName, sceneHash, label, createdAt }
        pendingUploads: new Map(),
        syncState: {
          rev: 0,
          author: null,
          partnerStatus: "synced", // "waiting" | "downloading" | "applying" | "synced"
          partnerProgress: 100,
          partnerAckedRev: 0,
          needFull: false,
          updatedAt: nowMs()
        },
        morphRev: 0,
        morphStates: new Map(), // userId -> { rev, action, userId, userName, morphData, updatedAt }
        events: [],
        nextEventId: 1,
        updatedAt: nowMs()
      };
      rooms.set(roomId, room);
      fromU.roomId = roomId;
      toU.roomId = roomId;
      users.set(fromU.userId, fromU);
      users.set(toU.userId, toU);

      return sendJson(res, 200, {
        ok: true,
        accepted: true,
        roomId,
        partnerName: fromU.displayName,
        partnerUsername: fromU.username
      });
    }

    // 6. Leave / Unpair
    if (req.method === "POST" && path === "/api/pair/leave") {
      const body = await readJsonBody(req);
      const userId = String(body.userId || "");
      const u = users.get(userId);
      const roomId = String(body.roomId || (u && u.roomId) || "");
      if (u) u.roomId = null;
      const rm = rooms.get(roomId);
      if (rm) {
        rm.members.delete(userId);
        for (const uid of rm.members.keys()) {
          const other = users.get(uid);
          if (other) other.roomId = null;
        }
        rooms.delete(roomId);
      }
      return sendJson(res, 200, { ok: true });
    }

    // 7. Chunked Scene/Delta Upload: INIT
    if (req.method === "POST" && path === "/api/room/scene/init") {
      const body = await readJsonBody(req);
      const rm = rooms.get(String(body.roomId || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const uploadId = genId("up");
      const totalChunks = Math.max(1, Math.min(250, parseInt(body.totalChunks, 10) || 1));
      const mode = body.mode === "delta" ? "delta" : "full";
      const baseRev = parseInt(body.baseRev, 10) || 0;
      rm.pendingUploads.set(uploadId, {
        chunks: new Array(totalChunks),
        totalChunks,
        totalBytes: parseInt(body.totalBytes, 10) || 0,
        mode,
        baseRev,
        userId: String(body.userId || ""),
        userName: String(body.userName || "Parceiro"),
        label: String(body.label || "Cena"),
        sceneHash: String(body.sceneHash || ""),
        createdAt: nowMs()
      });
      rm.updatedAt = nowMs();
      return sendJson(res, 200, { ok: true, uploadId });
    }

    // 8. Chunked Scene/Delta Upload: CHUNK
    if (req.method === "POST" && path === "/api/room/scene/chunk") {
      const body = await readJsonBody(req);
      const rm = rooms.get(String(body.roomId || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const up = rm.pendingUploads.get(String(body.uploadId || ""));
      if (!up) return sendJson(res, 404, { ok: false, error: "Upload não encontrado" });
      const idx = parseInt(body.index, 10);
      if (isNaN(idx) || idx < 0 || idx >= up.totalChunks) {
        return sendJson(res, 400, { ok: false, error: "Invalid chunk index" });
      }
      up.chunks[idx] = String(body.data || "");
      rm.updatedAt = nowMs();
      return sendJson(res, 200, { ok: true, index: idx });
    }

    // 9. Chunked Scene/Delta Upload: COMMIT
    if (req.method === "POST" && path === "/api/room/scene/commit") {
      const body = await readJsonBody(req);
      const rm = rooms.get(String(body.roomId || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const uploadId = String(body.uploadId || "");
      const up = rm.pendingUploads.get(uploadId);
      if (!up) return sendJson(res, 404, { ok: false, error: "Upload não encontrado" });

      const newRev = rm.sceneRev + 1;
      rm.sceneRev = newRev;
      rm.sceneAuthor = up.userId;
      rm.sceneAuthorName = up.userName;
      rm.sceneLabel = up.label;
      rm.sceneHash = up.sceneHash;

      rm.revisions.set(newRev, {
        rev: newRev,
        mode: up.mode,
        baseRev: up.baseRev,
        chunks: up.chunks,
        totalChunks: up.totalChunks,
        totalBytes: up.totalBytes,
        author: up.userId,
        authorName: up.userName,
        sceneHash: up.sceneHash,
        label: up.label,
        createdAt: nowMs()
      });
      pruneRevisions(rm);
      rm.pendingUploads.delete(uploadId);

      // Reset syncState so sender tracks partner's download in real time until 100% acked!
      rm.syncState = {
        rev: newRev,
        author: up.userId,
        partnerStatus: "waiting",
        partnerProgress: 0,
        partnerAckedRev: rm.syncState ? rm.syncState.partnerAckedRev : 0,
        needFull: false,
        updatedAt: nowMs()
      };
      rm.updatedAt = nowMs();
      return sendJson(res, 200, { ok: true, sceneRev: newRev, mode: up.mode });
    }

    // 10. Scene/Delta Download: META (supports ?rev=N for sequential delta catch-up)
    if (req.method === "GET" && path === "/api/room/scene/meta") {
      const rm = rooms.get(String(parsedUrl.searchParams.get("roomId") || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const reqRev = parseInt(parsedUrl.searchParams.get("rev"), 10) || rm.sceneRev;
      const userId = String(parsedUrl.searchParams.get("userId") || "");
      const revObj = rm.revisions.get(reqRev) || rm.revisions.get(rm.sceneRev);
      if (!revObj) return sendJson(res, 404, { ok: false, error: "Revisão não encontrada" });

      // Update live partner download status automatically when receiver fetches meta
      if (userId && userId !== revObj.author && rm.syncState && rm.syncState.rev === revObj.rev) {
        rm.syncState.partnerStatus = "downloading";
        rm.syncState.partnerProgress = Math.max(rm.syncState.partnerProgress || 0, 5);
        rm.syncState.updatedAt = nowMs();
      }

      return sendJson(res, 200, {
        ok: true,
        sceneRev: revObj.rev,
        mode: revObj.mode,
        baseRev: revObj.baseRev,
        totalChunks: revObj.totalChunks,
        totalBytes: revObj.totalBytes,
        authorUserId: revObj.author,
        authorName: revObj.authorName,
        sceneHash: revObj.sceneHash,
        label: revObj.label
      });
    }

    // 11. Scene/Delta Download: CHUNK (auto-reports live partner download % to sender!)
    if (req.method === "GET" && path === "/api/room/scene/chunk") {
      const rm = rooms.get(String(parsedUrl.searchParams.get("roomId") || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const reqRev = parseInt(parsedUrl.searchParams.get("rev"), 10) || rm.sceneRev;
      const userId = String(parsedUrl.searchParams.get("userId") || "");
      const revObj = rm.revisions.get(reqRev) || rm.revisions.get(rm.sceneRev);
      if (!revObj) return sendJson(res, 404, { ok: false, error: "Revisão não encontrada" });
      const idx = parseInt(parsedUrl.searchParams.get("index"), 10);
      if (isNaN(idx) || idx < 0 || idx >= revObj.chunks.length) {
        return sendJson(res, 400, { ok: false, error: "Invalid chunk index" });
      }

      if (userId && userId !== revObj.author && rm.syncState && rm.syncState.rev === revObj.rev) {
        const pct = Math.min(92, Math.max(5, Math.floor(((idx + 1) / revObj.totalChunks) * 90)));
        rm.syncState.partnerStatus = "downloading";
        rm.syncState.partnerProgress = pct;
        rm.syncState.updatedAt = nowMs();
      }

      return sendJson(res, 200, { ok: true, index: idx, data: revObj.chunks[idx] || "" });
    }

    // 11B. Partner Sync Progress / ACK (applying / synced / needFull)
    if (req.method === "POST" && path === "/api/room/sync/progress") {
      const body = await readJsonBody(req);
      const rm = rooms.get(String(body.roomId || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const userId = String(body.userId || "");
      const rev = parseInt(body.rev, 10) || rm.sceneRev;
      const status = String(body.status || "downloading");
      const progress = Math.max(0, Math.min(100, parseInt(body.progress, 10) || 0));

      if (rm.syncState && userId !== rm.syncState.author) {
        if (body.needFull === true) {
          rm.syncState.needFull = true;
          rm.syncState.partnerStatus = "waiting";
          rm.syncState.partnerProgress = 0;
        } else if (rev >= rm.syncState.rev) {
          rm.syncState.partnerStatus = status;
          rm.syncState.partnerProgress = progress;
          if (status === "synced" || progress >= 100) {
            rm.syncState.partnerProgress = 100;
            rm.syncState.partnerStatus = "synced";
            rm.syncState.partnerAckedRev = Math.max(rm.syncState.partnerAckedRev || 0, rev);
          }
        }
        rm.syncState.updatedAt = nowMs();
      }
      rm.updatedAt = nowMs();
      return sendJson(res, 200, { ok: true });
    }

    // 11C. Live Player Morph / Reset Morph Sync (POST to broadcast, GET to fetch partner's morph)
    if (req.method === "POST" && path === "/api/room/morph") {
      const body = await readJsonBody(req);
      const rm = rooms.get(String(body.roomId || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const userId = String(body.userId || "");
      const action = body.action === "reset" ? "reset" : "apply";
      rm.morphRev = (rm.morphRev || 0) + 1;
      rm.morphStates.set(userId, {
        rev: rm.morphRev,
        action,
        userId,
        userName: String(body.userName || "Parceiro"),
        morphData: action === "apply" ? (body.morphData || null) : null,
        updatedAt: nowMs()
      });
      rm.updatedAt = nowMs();
      return sendJson(res, 200, { ok: true, morphRev: rm.morphRev });
    }

    if (req.method === "GET" && path === "/api/room/morph") {
      const rm = rooms.get(String(parsedUrl.searchParams.get("roomId") || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const myUserId = String(parsedUrl.searchParams.get("userId") || "");
      let latest = null;
      for (const [uid, st] of rm.morphStates.entries()) {
        if (uid !== myUserId) {
          if (!latest || st.rev > latest.rev) latest = st;
        }
      }
      return sendJson(res, 200, { ok: true, morphRev: rm.morphRev || 0, morph: latest });
    }

    // 12. Real-time Playback Control Event
    if (req.method === "POST" && path === "/api/room/control") {
      const body = await readJsonBody(req);
      const rm = rooms.get(String(body.roomId || ""));
      if (!rm) return sendJson(res, 404, { ok: false, error: "Sala não encontrada" });
      const ev = {
        id: rm.nextEventId++,
        fromUserId: String(body.userId || ""),
        fromName: String(body.userName || "Parceiro"),
        action: String(body.action || ""),
        time: Number(body.time) || 0,
        isReverse: body.isReverse === true,
        speed: Number(body.speed) || 1.0,
        isLooping: body.isLooping === true,
        ts: nowMs()
      };
      rm.events.push(ev);
      if (rm.events.length > 60) rm.events.shift();
      rm.updatedAt = nowMs();
      return sendJson(res, 200, { ok: true, eventId: ev.id });
    }

    // 13. Fast Room Poll (includes live syncStatus so sender sees partner download %!)
    if (req.method === "GET" && path === "/api/room/poll") {
      const roomId = String(parsedUrl.searchParams.get("roomId") || "");
      const userId = String(parsedUrl.searchParams.get("userId") || "");
      const lastEventId = parseInt(parsedUrl.searchParams.get("lastEventId"), 10) || 0;
      const rm = rooms.get(roomId);
      if (!rm) return sendJson(res, 200, { ok: true, roomClosed: true });

      const u = users.get(userId);
      if (u) u.lastSeen = nowMs();
      const partner = getPartnerInfo(rm, userId);
      const newEvents = rm.events.filter((e) => e.id > lastEventId && e.fromUserId !== userId);
      return sendJson(res, 200, {
        ok: true,
        roomClosed: false,
        partnerOnline: partner ? partner.online : false,
        partnerName: partner ? partner.displayName : "Parceiro",
        sceneRev: rm.sceneRev,
        sceneAuthor: rm.sceneAuthor,
        sceneAuthorName: rm.sceneAuthorName,
        sceneHash: rm.sceneHash,
        sceneLabel: rm.sceneLabel,
        syncStatus: rm.syncState || null,
        morphRev: rm.morphRev || 0,
        latestEventId: rm.nextEventId - 1,
        events: newEvents
      });
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || "Internal error" });
  }
});

server.listen(PORT, () => {
  console.log(`Blockbuster Studio Pro Multiplayer Relay (v26) listening on port ${PORT}`);
});
