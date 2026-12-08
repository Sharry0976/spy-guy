/**
 * WebSocket NetworkAdapter for Spy Guy (full-stack Node.js version).
 *
 * Connects automatically to the same origin serving the app (ws:// or wss://)
 * and also relays WebRTC voice signaling packets (VOICE_STATUS / VOICE_SIGNAL).
 */

import { NetworkAdapter } from './adapter.js';

const SESSION_TOKEN_KEY = 'spyguy_session_token';
const PLAYER_ID_KEY = 'spyguy_player_id';

function randomToken(prefix = 'id') {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function getOrCreateSessionIdentity() {
  try {
    let sessionToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
    let playerId = sessionStorage.getItem(PLAYER_ID_KEY);
    if (!sessionToken) {
      sessionToken = randomToken('tok');
      sessionStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
    }
    if (!playerId) {
      playerId = randomToken('p');
      sessionStorage.setItem(PLAYER_ID_KEY, playerId);
    }
    return { sessionToken, playerId };
  } catch {
    return { sessionToken: randomToken('tok'), playerId: randomToken('p') };
  }
}

export function getDefaultWsUrl() {
  if (typeof window === 'undefined' || !window.location?.host) {
    return 'ws://localhost:3000';
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}`;
}

export class WebSocketAdapter extends NetworkAdapter {
  /**
   * @param {object} [options={}]
   * @param {string} [options.serverUrl]
   * @param {Function} [options.WebSocketClass]
   */
  constructor(options = {}) {
    super();
    this.serverUrl = options.serverUrl || getDefaultWsUrl();
    this.WebSocketClass = options.WebSocketClass || globalThis.WebSocket;

    const identity = getOrCreateSessionIdentity();
    this.sessionToken = identity.sessionToken;
    this.playerId = identity.playerId;

    this.socket = null;
    this.roomCode = null;
    this.playerName = null;
    this.isHost = false;
    this.voiceRoster = [];
    this.iceServers = [];

    this._manualDisconnect = false;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
  }

  _requireSocketSupport() {
    if (!this.WebSocketClass) {
      throw new Error('WebSocket is not supported in this browser.');
    }
  }

  async _connectAndSend(
    handshakePacket,
    statusText,
    { resetAttempts = true, isReconnect = false } = {}
  ) {
    this._requireSocketSupport();
    this.disconnect({ sendLeave: false });
    this._manualDisconnect = false;
    if (resetAttempts) {
      this._reconnectAttempts = 0;
    }

    this.emit('status', {
      status: 'connecting',
      message: statusText,
      roomCode: this.roomCode,
      isHost: this.isHost,
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new this.WebSocketClass(this.serverUrl);
      this.socket = ws;

      const timer = setTimeout(() => {
        if (!settled && this.socket === ws) {
          settled = true;
          this.disconnect({ sendLeave: false });
          reject(new Error(`Timed out connecting to server (${this.serverUrl}).`));
        }
      }, 20000);

      ws.addEventListener('open', () => {
        if (this.socket !== ws) return;
        this._reconnectAttempts = 0;
        ws.send(JSON.stringify(handshakePacket));
      });

      ws.addEventListener('message', (event) => {
        if (this.socket !== ws) return;
        let packet;
        try {
          packet = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!packet || typeof packet.type !== 'string') return;

        if (packet.type === 'WELCOME') {
          this.roomCode = packet.roomCode;
          this.playerId = packet.playerId;
          if (Array.isArray(packet.iceServers)) {
            this.iceServers = packet.iceServers;
          }
          try {
            sessionStorage.setItem(PLAYER_ID_KEY, packet.playerId);
          } catch {
            // ignore
          }
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.emit('status', {
              status: 'connected',
              reconnected: isReconnect,
              message: isReconnect
                ? `Reconnected to room ${this.roomCode}`
                : `Connected to room ${this.roomCode}`,
              roomCode: this.roomCode,
              isHost: this.isHost,
            });
            resolve({ roomCode: this.roomCode, playerId: this.playerId });
          } else {
            this.emit('status', {
              status: 'connected',
              reconnected: true,
              message: `Reconnected to room ${this.roomCode}`,
              roomCode: this.roomCode,
              isHost: this.isHost,
            });
          }
          return;
        }

        if (packet.type === 'JOIN_REJECTED') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.disconnect({ sendLeave: false });
            reject(new Error(packet.error || 'Rejected by server.'));
          }
          return;
        }

        if (packet.type === 'STATE_SYNC') {
          const me = packet.view?.publicState?.players?.find((p) => p.id === this.playerId);
          if (me) this.isHost = Boolean(me.isHost);
          this.emit('state', packet.view);
          return;
        }

        if (packet.type === 'CHAT_MESSAGE') {
          this.emit('chat', packet.message);
          return;
        }

        if (packet.type === 'VOICE_ROSTER') {
          this.voiceRoster = Array.isArray(packet.peers) ? packet.peers : [];
          this.emit('voice-roster', this.voiceRoster);
          return;
        }

        if (packet.type === 'VOICE_SIGNAL') {
          this.emit('voice-signal', {
            fromId: packet.fromId,
            signal: packet.signal,
          });
          return;
        }

        if (packet.type === 'CUSTOM_PAIRS_SAVED') {
          this.emit('custom-pairs-saved', {
            addedCount: packet.addedCount,
            totalCount: packet.totalCount,
          });
          return;
        }

        if (packet.type === 'ACTION_ERROR') {
          this.emit('error', { message: packet.error });
        }
      });

      ws.addEventListener('error', () => {
        if (this.socket !== ws) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Could not connect to server at ${this.serverUrl}.`));
        }
      });

      ws.addEventListener('close', () => {
        if (this.socket !== ws) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Connection closed by server (${this.serverUrl}).`));
          return;
        }
        if (!this._manualDisconnect && this.roomCode) {
          this._scheduleReconnect();
        }
      });
    });
  }

  _scheduleReconnect() {
    if (this._manualDisconnect || !this.roomCode || !this.playerName) return;
    if (this._reconnectAttempts >= 6) {
      this.emit('status', {
        status: 'disconnected',
        message: 'Disconnected (Tap to retry)',
        roomCode: this.roomCode,
        isHost: this.isHost,
      });
      return;
    }

    this.emit('status', {
      status: 'reconnecting',
      message: 'Reconnecting...',
      roomCode: this.roomCode,
      isHost: this.isHost,
    });

    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    const delayMs = Math.min(8000, 1000 * 2 ** this._reconnectAttempts);
    this._reconnectAttempts += 1;

    this._reconnectTimer = setTimeout(() => {
      if (this._manualDisconnect || !this.roomCode) return;
      this._connectAndSend(
        {
          type: 'JOIN_ROOM',
          roomCode: this.roomCode,
          playerName: this.playerName,
          playerId: this.playerId,
          sessionToken: this.sessionToken,
        },
        'Reconnecting...',
        { resetAttempts: false, isReconnect: true }
      ).catch(() => {
        this._scheduleReconnect();
      });
    }, delayMs);
  }

  reconnectNow() {
    if (this._manualDisconnect || !this.roomCode || !this.playerName) return;
    this._reconnectAttempts = 0;
    this._connectAndSend(
      {
        type: 'JOIN_ROOM',
        roomCode: this.roomCode,
        playerName: this.playerName,
        playerId: this.playerId,
        sessionToken: this.sessionToken,
      },
      'Reconnecting...',
      { resetAttempts: true, isReconnect: true }
    ).catch(() => {
      this._scheduleReconnect();
    });
  }

  async createRoom(playerName) {
    const cleanName = String(playerName ?? '').trim();
    if (!cleanName) throw new Error('Please enter your name before creating a room.');
    this.isHost = true;
    this.playerName = cleanName;
    this.roomCode = null;
    return this._connectAndSend(
      {
        type: 'CREATE_ROOM',
        playerName: cleanName,
        playerId: this.playerId,
        sessionToken: this.sessionToken,
      },
      'Creating room...'
    );
  }

  async joinRoom(roomCode, playerName) {
    const cleanCode = String(roomCode ?? '').trim().toUpperCase();
    const cleanName = String(playerName ?? '').trim();
    if (!cleanCode || cleanCode.length < 4) throw new Error('Please enter a valid room code.');
    if (!cleanName) throw new Error('Please enter your name before joining.');
    this.isHost = false;
    this.roomCode = cleanCode;
    this.playerName = cleanName;
    return this._connectAndSend(
      {
        type: 'JOIN_ROOM',
        roomCode: cleanCode,
        playerName: cleanName,
        playerId: this.playerId,
        sessionToken: this.sessionToken,
      },
      `Joining room ${cleanCode}...`
    );
  }

  dispatch(action) {
    if (!this.socket || this.socket.readyState !== 1) {
      this.emit('error', { message: 'Not connected to game server.' });
      return;
    }
    this.socket.send(JSON.stringify({ type: 'ACTION', action }));
  }

  sendChat(text) {
    if (!this.socket || this.socket.readyState !== 1) {
      this.emit('error', { message: 'Not connected to game server.' });
      return;
    }
    this.socket.send(JSON.stringify({ type: 'CHAT', text }));
  }

  saveCustomPairsToServer() {
    if (!this.socket || this.socket.readyState !== 1) {
      this.emit('error', { message: 'Not connected to game server.' });
      return;
    }
    this.socket.send(JSON.stringify({ type: 'SAVE_CUSTOM_PAIRS' }));
  }

  setVoiceJoined(joined) {
    if (!this.socket || this.socket.readyState !== 1) return;
    this.socket.send(JSON.stringify({ type: 'VOICE_STATUS', joined: Boolean(joined) }));
  }

  sendVoiceSignal(targetId, signal) {
    if (!this.socket || this.socket.readyState !== 1) return;
    this.socket.send(JSON.stringify({ type: 'VOICE_SIGNAL', targetId, signal }));
  }

  getVoicePeers() {
    return [...this.voiceRoster];
  }

  getIceServers() {
    return [...this.iceServers];
  }

  disconnect({ sendLeave = true } = {}) {
    this._manualDisconnect = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.socket) {
      if (sendLeave && this.socket.readyState === 1 && this.roomCode) {
        try {
          this.socket.send(JSON.stringify({ type: 'LEAVE_ROOM' }));
        } catch {
          // ignore
        }
      }
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (sendLeave) {
      this.roomCode = null;
      this.isHost = false;
      this.voiceRoster = [];
      this.iceServers = [];
    }
  }
}
