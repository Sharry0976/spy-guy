/**
 * Automated verification for Spy Guy's RoomManager + WebSocketAdapter,
 * including voice roster and WebRTC signaling relay.
 */

import { createRoomManager } from '../roomManager.js';
import { WebSocketAdapter } from '../src/network/wsAdapter.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(
      `${msg || 'Mismatch'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    );
  }
}

function createMockWebSocketClass(roomManager) {
  const socketsByRoom = new Map();

  function sendToSocket(sock, obj) {
    if (sock.readyState !== 1) return;
    const data = JSON.stringify(obj);
    setTimeout(() => sock._emit('message', { data }), 0);
  }

  function broadcastViews(roomCode) {
    const roomMap = socketsByRoom.get(roomCode);
    if (!roomMap) return;
    for (const { playerId, view } of roomManager.getPlayerViews(roomCode)) {
      const s = roomMap.get(playerId);
      if (s) sendToSocket(s, { type: 'STATE_SYNC', view });
    }
  }

  function broadcastRoster(roomCode) {
    const roomMap = socketsByRoom.get(roomCode);
    if (!roomMap) return;
    const peers = roomManager.getVoiceRoster(roomCode);
    for (const s of roomMap.values()) sendToSocket(s, { type: 'VOICE_ROSTER', peers });
  }

  return class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this._listeners = new Map();
      this._session = { roomCode: null, playerId: null };
      setTimeout(() => {
        this.readyState = 1;
        this._emit('open', {});
      }, 0);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    _emit(type, evt) {
      for (const fn of this._listeners.get(type) || []) fn(evt);
    }
    send(raw) {
      const packet = JSON.parse(raw);
      if (packet.type === 'CREATE_ROOM') {
        const res = roomManager.createRoom(packet);
        if (!res.ok) return sendToSocket(this, { type: 'JOIN_REJECTED', error: res.error });
        this._session = { roomCode: res.roomCode, playerId: res.playerId };
        if (!socketsByRoom.has(res.roomCode)) socketsByRoom.set(res.roomCode, new Map());
        socketsByRoom.get(res.roomCode).set(res.playerId, this);
        sendToSocket(this, { type: 'WELCOME', roomCode: res.roomCode, playerId: res.playerId });
        broadcastViews(res.roomCode);
        return;
      }
      if (packet.type === 'JOIN_ROOM') {
        const res = roomManager.joinRoom(packet);
        if (!res.ok) return sendToSocket(this, { type: 'JOIN_REJECTED', error: res.error });
        this._session = { roomCode: res.roomCode, playerId: res.playerId };
        if (!socketsByRoom.has(res.roomCode)) socketsByRoom.set(res.roomCode, new Map());
        socketsByRoom.get(res.roomCode).set(res.playerId, this);
        sendToSocket(this, { type: 'WELCOME', roomCode: res.roomCode, playerId: res.playerId });
        broadcastViews(res.roomCode);
        return;
      }
      const { roomCode, playerId } = this._session;
      if (packet.type === 'ACTION') {
        const res = roomManager.applyRoomAction(roomCode, playerId, packet.action);
        if (!res.ok) return sendToSocket(this, { type: 'ACTION_ERROR', error: res.error });
        broadcastViews(roomCode);
        return;
      }
      if (packet.type === 'CHAT') {
        const msg = roomManager.buildChatMessage(roomCode, playerId, packet.text);
        const roomMap = socketsByRoom.get(roomCode);
        if (msg && roomMap) {
          for (const s of roomMap.values()) sendToSocket(s, { type: 'CHAT_MESSAGE', message: msg });
        }
        return;
      }
      if (packet.type === 'VOICE_STATUS') {
        roomManager.setVoiceJoined(roomCode, playerId, Boolean(packet.joined));
        broadcastRoster(roomCode);
        return;
      }
      if (packet.type === 'VOICE_SIGNAL') {
        const target = socketsByRoom.get(roomCode)?.get(packet.targetId);
        if (target) sendToSocket(target, { type: 'VOICE_SIGNAL', fromId: playerId, signal: packet.signal });
        return;
      }
      if (packet.type === 'SAVE_CUSTOM_PAIRS') {
        const res = roomManager.saveRoomCustomPairs(roomCode, playerId);
        if (!res.ok) return sendToSocket(this, { type: 'ACTION_ERROR', error: res.error });
        sendToSocket(this, {
          type: 'CUSTOM_PAIRS_SAVED',
          addedCount: res.addedCount,
          totalCount: res.totalCount,
        });
        broadcastViews(roomCode);
        return;
      }
      if (packet.type === 'LEAVE_ROOM') {
        socketsByRoom.get(roomCode)?.delete(playerId);
        const left = roomManager.leaveRoom(roomCode, playerId);
        if (!left.deleted) {
          broadcastViews(roomCode);
          broadcastRoster(roomCode);
        }
      }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this._emit('close', {});
    }
    simulateUnexpectedDrop() {
      this.readyState = 3;
      const { roomCode, playerId } = this._session;
      if (roomCode && playerId) {
        roomManager.setPlayerConnected(roomCode, playerId, false);
        broadcastViews(roomCode);
        broadcastRoster(roomCode);
      }
      this._emit('close', {});
    }
  };
}

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

export async function runAllWsTests() {
  const results = [];
  async function runTest(name, fn) {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (err) {
      results.push({ name, passed: false, error: err.message });
    }
  }

  await runTest('RoomManager + WebSocketAdapter: 3-player game, chat, voice relay, and Host promotion', async () => {
    const rm = createRoomManager();
    const MockWS = createMockWebSocketClass(rm);
    const url = 'wss://mock.spyguy';

    const a1 = new WebSocketAdapter({ serverUrl: url, WebSocketClass: MockWS });
    const a2 = new WebSocketAdapter({ serverUrl: url, WebSocketClass: MockWS });
    const a3 = new WebSocketAdapter({ serverUrl: url, WebSocketClass: MockWS });
    a1.playerId = 'sg-p1';
    a1.sessionToken = 'sg-t1';
    a2.playerId = 'sg-p2';
    a2.sessionToken = 'sg-t2';
    a3.playerId = 'sg-p3';
    a3.sessionToken = 'sg-t3';

    let v2 = null;
    a2.on('state', (v) => (v2 = v));

    const { roomCode } = await a1.createRoom('Alex');
    await a2.joinRoom(roomCode, 'Bob');
    await a3.joinRoom(roomCode, 'Cara');
    await wait(30);

    // Chat
    const chats = [];
    a3.on('chat', (m) => chats.push(m));
    a2.sendChat('Ready!');
    await wait(30);
    assertEqual(chats[0].text, 'Ready!');

    // Voice roster + WebRTC signal relay
    let gotSignal = null;
    a2.on('voice-signal', (s) => (gotSignal = s));
    a1.setVoiceJoined(true);
    a2.setVoiceJoined(true);
    await wait(30);
    assertEqual(a1.getVoicePeers().length, 2);
    a1.sendVoiceSignal('sg-p2', { sdp: { type: 'offer', sdp: 'fake' } });
    await wait(30);
    assertEqual(gotSignal.fromId, 'sg-p1');

    // Start game & Host leave promotion
    a1.dispatch({ type: 'START_GAME' });
    await wait(30);
    assertEqual(v2.publicState.phase, 'DEAL_WORDS');
    a1.disconnect();
    await wait(30);
    const bob = v2.publicState.players.find((p) => p.id === 'sg-p2');
    assert(bob && bob.isHost === true, 'Bob should become Host');

    a2.disconnect();
    a3.disconnect();
  });

  await runTest('WebSocketAdapter: Auto-reconnects on unexpected drop using sessionToken', async () => {
    const rm = createRoomManager();
    const MockWS = createMockWebSocketClass(rm);
    const a1 = new WebSocketAdapter({ serverUrl: 'wss://mock.spyguy', WebSocketClass: MockWS });
    a1.playerId = 'sg-rec-1';
    a1.sessionToken = 'sg-rec-tok';

    const statuses = [];
    a1.on('status', (s) => statuses.push(s));

    await a1.createRoom('Alex');
    a1.socket.simulateUnexpectedDrop();
    await wait(1150);

    assert(statuses.some((s) => s.status === 'reconnecting'), 'Should emit reconnecting');
    const lastStatus = statuses[statuses.length - 1];
    assertEqual(lastStatus.status, 'connected', 'Should reconnect');
    assertEqual(lastStatus.reconnected, true, 'Should flag reconnected: true');
    a1.disconnect();
  });

  await runTest('RoomManager: Persists custom pairs on room end and lets later rooms reuse them', async () => {
    const saved = [];
    const memoryCommunityStore = {
      getPairs: () => saved.map((p) => ({ ...p })),
      getCount: () => saved.length,
      addPairs: (items) => {
        let added = 0;
        for (const item of items) {
          if (!saved.some((s) => s.wordA === item.wordA && s.wordB === item.wordB)) {
            saved.push({
              id: `community-${saved.length + 1}`,
              category: 'Community',
              wordA: item.wordA,
              wordB: item.wordB,
            });
            added += 1;
          }
        }
        return { addedCount: added, totalCount: saved.length };
      },
    };

    const rm = createRoomManager({ communityWordStore: memoryCommunityStore });
    const MockWS = createMockWebSocketClass(rm);

    const a1 = new WebSocketAdapter({ serverUrl: 'wss://mock.spyguy', WebSocketClass: MockWS });
    a1.playerId = 'p1';
    a1.sessionToken = 't1';
    await a1.createRoom('Alex');
    a1.dispatch({ type: 'UPDATE_SETTINGS', payload: { saveCustomPairsOnEnd: true } });
    a1.dispatch({ type: 'ADD_CUSTOM_PAIR', payload: { wordA: 'Samosa', wordB: 'Kachori' } });
    await wait(30);

    // Room 1 ends when sole player leaves -> automatically stores pair in backend store
    a1.disconnect();
    await wait(30);
    assertEqual(rm.getCommunityWordCount(), 1, 'Custom pair should persist when room ends');

    // Room 2 starts and picks from 'community' category without spoiling players
    const b1 = new WebSocketAdapter({ serverUrl: 'wss://mock.spyguy', WebSocketClass: MockWS });
    const b2 = new WebSocketAdapter({ serverUrl: 'wss://mock.spyguy', WebSocketClass: MockWS });
    const b3 = new WebSocketAdapter({ serverUrl: 'wss://mock.spyguy', WebSocketClass: MockWS });
    b1.playerId = 'b1'; b1.sessionToken = 'bt1';
    b2.playerId = 'b2'; b2.sessionToken = 'bt2';
    b3.playerId = 'b3'; b3.sessionToken = 'bt3';

    let b1View = null;
    b1.on('state', (v) => (b1View = v));
    const { roomCode } = await b1.createRoom('Ben');
    await b2.joinRoom(roomCode, 'Cara');
    await b3.joinRoom(roomCode, 'Dan');
    await wait(30);

    assertEqual(b1View.publicState.communityWordCount, 1);
    b1.dispatch({ type: 'UPDATE_SETTINGS', payload: { category: 'community' } });
    b1.dispatch({ type: 'START_GAME' });
    await wait(30);

    assertEqual(b1View.publicState.phase, 'DEAL_WORDS');
    assert(
      b1View.privateState.word === 'Samosa' || b1View.privateState.word === 'Kachori',
      'New room should deal the saved community pair'
    );

    b1.disconnect();
    b2.disconnect();
    b3.disconnect();
  });

  return results;
}
