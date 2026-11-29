/**
 * Standalone Node.js + WebSocket server for Who's the Spy.
 *
 * Endpoints:
 * - GET /        -> JSON status & WebSocket connection info
 * - GET /health  -> Health check for Render / Railway / Fly.io
 * - WS  /        -> Game room WebSocket protocol
 */

import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { createRoomManager } from './roomManager.js';

const PORT = Number(process.env.PORT || 3000);

const roomManager = createRoomManager();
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

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'spy-guy-server',
        rooms: roomManager.getRoomCount(),
        connections: wss.clients.size,
      })
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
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
      });
      broadcastRoomViews(res.roomCode);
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
      });
      broadcastRoomViews(res.roomCode);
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
      return;
    }

    if (packet.type === 'CHAT') {
      const msg = roomManager.buildChatMessage(roomCode, playerId, packet.text);
      if (msg) {
        broadcastRoomChat(roomCode, msg);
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
      }
    }
  });
});

// 25s ping-pong heartbeat to keep mobile & cloud proxy WebSockets alive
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

server.listen(PORT, () => {
  console.log(`spy-guy WebSocket server listening on port ${PORT}`);
});
