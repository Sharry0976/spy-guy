/**
 * Complete full-stack Node.js + WebSocket server for Spy Guy.
 *
 * Serves:
 * - Static frontend (index.html, styles/, src/)
 * - Health check endpoint (GET /health)
 * - WebSocket multiplayer rooms, chat, and WebRTC voice signaling
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { createRoomManager } from './roomManager.js';
import { createCommunityWordStore } from './communityWordStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname);

const PORT = Number(process.env.PORT || 3000);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

function getServerIceServers() {
  const servers = [...DEFAULT_STUN_SERVERS];

  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((entry) => entry && entry.urls);
      }
    } catch {
      // ignore malformed ICE_SERVERS_JSON and fall back to env/default
    }
  }

  const rawTurnUrls = process.env.TURN_URL || process.env.TURN_URLS || '';
  const turnUrls = rawTurnUrls
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  if (turnUrls.length > 0) {
    const turnEntry = {
      urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls,
    };
    if (process.env.TURN_USERNAME) turnEntry.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) turnEntry.credential = process.env.TURN_CREDENTIAL;
    servers.push(turnEntry);
  }

  return servers;
}

const communityWordsFile =
  process.env.CUSTOM_WORDS_FILE || path.join(ROOT_DIR, 'data', 'community-pairs.json');
const communityWordStore = createCommunityWordStore({ filePath: communityWordsFile });
const roomManager = createRoomManager({ communityWordStore });
/** @type {Map<string, Map<string, WebSocket>>} roomCode -> (playerId -> ws) */
const socketsByRoom = new Map();

function sendJson(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function registerSocket(roomCode, playerId, ws) {
  if (!socketsByRoom.has(roomCode)) {
    socketsByRoom.set(roomCode, new Map());
  }
  const roomSockets = socketsByRoom.get(roomCode);
  const previous = roomSockets.get(playerId);
  if (previous && previous !== ws) {
    try {
      previous.close(4000, 'Replaced by reconnected session');
    } catch {
      // ignore
    }
  }
  roomSockets.set(playerId, ws);
}

function broadcastRoomViews(roomCode) {
  const roomSockets = socketsByRoom.get(roomCode);
  if (!roomSockets) return;

  const views = roomManager.getPlayerViews(roomCode);
  for (const { playerId, view } of views) {
    const sock = roomSockets.get(playerId);
    if (sock) {
      sendJson(sock, { type: 'STATE_SYNC', view });
    }
  }
}

function broadcastRoomChat(roomCode, message) {
  const roomSockets = socketsByRoom.get(roomCode);
  if (!roomSockets) return;
  for (const sock of roomSockets.values()) {
    sendJson(sock, { type: 'CHAT_MESSAGE', message });
  }
}

function broadcastVoiceRoster(roomCode) {
  const roomSockets = socketsByRoom.get(roomCode);
  if (!roomSockets) return;
  const peers = roomManager.getVoiceRoster(roomCode);
  for (const sock of roomSockets.values()) {
    sendJson(sock, { type: 'VOICE_ROSTER', peers });
  }
}

async function serveStaticFile(reqPath, res) {
  const cleanUrlPath = reqPath.split('?')[0];
  const relPath = cleanUrlPath === '/' ? 'index.html' : cleanUrlPath.replace(/^\/+/, '');
  const resolved = path.resolve(ROOT_DIR, relPath);

  if (resolved !== ROOT_DIR && !resolved.startsWith(ROOT_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const content = await fs.readFile(resolved);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const reqPath = (req.url || '/').split('?')[0];

  if (reqPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'spy-guy',
        rooms: roomManager.getRoomCount(),
        connections: wss.clients.size,
        communityWords: communityWordStore.getCount(),
      })
    );
    return;
  }

  if (reqPath === '/api/ice-servers') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ iceServers: getServerIceServers() }));
    return;
  }

  await serveStaticFile(req.url || '/', res);
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.session = { roomCode: null, playerId: null };

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let packet;
    try {
      packet = JSON.parse(String(raw));
    } catch {
      sendJson(ws, { type: 'ACTION_ERROR', error: 'Malformed JSON packet.' });
      return;
    }
    if (!packet || typeof packet.type !== 'string') return;

    if (packet.type === 'CREATE_ROOM') {
      const res = roomManager.createRoom({
        playerName: packet.playerName,
        playerId: packet.playerId,
        sessionToken: packet.sessionToken,
      });
      if (!res.ok) {
        sendJson(ws, { type: 'JOIN_REJECTED', error: res.error });
        return;
      }
      ws.session = { roomCode: res.roomCode, playerId: res.playerId };
      registerSocket(res.roomCode, res.playerId, ws);
      sendJson(ws, {
        type: 'WELCOME',
        roomCode: res.roomCode,
        playerId: res.playerId,
        iceServers: getServerIceServers(),
      });
      broadcastRoomViews(res.roomCode);
      sendJson(ws, {
        type: 'VOICE_ROSTER',
        peers: roomManager.getVoiceRoster(res.roomCode),
      });
      return;
    }

    if (packet.type === 'JOIN_ROOM') {
      const res = roomManager.joinRoom({
        roomCode: packet.roomCode,
        playerName: packet.playerName,
        playerId: packet.playerId,
        sessionToken: packet.sessionToken,
      });
      if (!res.ok) {
        sendJson(ws, { type: 'JOIN_REJECTED', error: res.error });
        return;
      }
      ws.session = { roomCode: res.roomCode, playerId: res.playerId };
      registerSocket(res.roomCode, res.playerId, ws);
      sendJson(ws, {
        type: 'WELCOME',
        roomCode: res.roomCode,
        playerId: res.playerId,
        iceServers: getServerIceServers(),
      });
      broadcastRoomViews(res.roomCode);
      sendJson(ws, {
        type: 'VOICE_ROSTER',
        peers: roomManager.getVoiceRoster(res.roomCode),
      });
      return;
    }

    const { roomCode, playerId } = ws.session;
    if (!roomCode || !playerId) {
      sendJson(ws, { type: 'ACTION_ERROR', error: 'Join or create a room first.' });
      return;
    }

    if (packet.type === 'ACTION') {
      const res = roomManager.applyRoomAction(roomCode, playerId, packet.action);
      if (!res.ok) {
        sendJson(ws, { type: 'ACTION_ERROR', error: res.error });
        return;
      }
      broadcastRoomViews(roomCode);
      broadcastVoiceRoster(roomCode);
      return;
    }

    if (packet.type === 'CHAT') {
      const msg = roomManager.buildChatMessage(roomCode, playerId, packet.text);
      if (msg) {
        broadcastRoomChat(roomCode, msg);
      }
      return;
    }

    if (packet.type === 'VOICE_STATUS') {
      roomManager.setVoiceJoined(roomCode, playerId, Boolean(packet.joined));
      broadcastVoiceRoster(roomCode);
      return;
    }

    if (packet.type === 'VOICE_SIGNAL') {
      const targetSock = socketsByRoom.get(roomCode)?.get(packet.targetId);
      if (targetSock) {
        sendJson(targetSock, {
          type: 'VOICE_SIGNAL',
          fromId: playerId,
          signal: packet.signal,
        });
      }
      return;
    }

    if (packet.type === 'SAVE_CUSTOM_PAIRS') {
      const res = roomManager.saveRoomCustomPairs(roomCode, playerId);
      if (!res.ok) {
        sendJson(ws, { type: 'ACTION_ERROR', error: res.error });
        return;
      }
      sendJson(ws, {
        type: 'CUSTOM_PAIRS_SAVED',
        addedCount: res.addedCount,
        totalCount: res.totalCount,
      });
      for (const activeCode of socketsByRoom.keys()) {
        broadcastRoomViews(activeCode);
      }
      return;
    }

    if (packet.type === 'LEAVE_ROOM') {
      const roomSockets = socketsByRoom.get(roomCode);
      if (roomSockets && roomSockets.get(playerId) === ws) {
        roomSockets.delete(playerId);
      }
      const left = roomManager.leaveRoom(roomCode, playerId);
      ws.session = { roomCode: null, playerId: null };
      if (left.deleted) {
        socketsByRoom.delete(roomCode);
      } else {
        broadcastRoomViews(roomCode);
        broadcastVoiceRoster(roomCode);
      }
    }
  });

  ws.on('close', () => {
    const { roomCode, playerId } = ws.session;
    if (!roomCode || !playerId) return;

    const roomSockets = socketsByRoom.get(roomCode);
    if (roomSockets && roomSockets.get(playerId) === ws) {
      roomSockets.delete(playerId);
      const updated = roomManager.setPlayerConnected(roomCode, playerId, false);
      if (updated.ok) {
        broadcastRoomViews(roomCode);
        broadcastVoiceRoster(roomCode);
      }
    }
  });
});

// 25s ping-pong heartbeat keeps mobile & proxy WebSockets alive
const heartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

const cleanupInterval = setInterval(() => {
  const removed = roomManager.cleanupInactiveRooms();
  if (removed > 0) {
    for (const code of socketsByRoom.keys()) {
      if (!roomManager.getRoomState(code)) {
        socketsByRoom.delete(code);
      }
    }
  }
}, 15 * 60 * 1000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
  clearInterval(cleanupInterval);
});

await communityWordStore.load();
server.listen(PORT, () => {
  console.log(`Spy Guy full-stack server listening on port ${PORT}`);
});
