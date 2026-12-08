/**
 * Multi-room coordinator for Spy Guy Node.js + WebSocket server.
 * Imports the unchanged pure Game Engine from ./src/engine/.
 */

import { createInitialState, applyAction } from './src/engine/gameEngine.js';
import { getViewForPlayer } from './src/engine/projections.js';

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateUniqueRoomCode(existingCodes) {
  for (let attempt = 0; attempt < 25; attempt++) {
    let code = '';
    for (let i = 0; i < 5; i++) {
      code += ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)];
    }
    if (!existingCodes.has(code)) return code;
  }
  throw new Error('Unable to allocate unique room code.');
}

export function createRoomManager({ communityWordStore = null } = {}) {
  /** @type {Map<string, { state: object, voiceJoinedIds: Set<string>, persistedPairIds: Set<string>, createdAt: number, lastActivityAt: number }>} */
  const rooms = new Map();
  let msgSeq = 1;

  function touch(room) {
    room.lastActivityAt = Date.now();
  }

  function getCommunityCount() {
    return communityWordStore ? communityWordStore.getCount() : 0;
  }

  function persistRoomCustomPairs(room, { force = false } = {}) {
    if (!communityWordStore || !room) {
      return { addedCount: 0, totalCount: getCommunityCount() };
    }
    if (!force && !room.state.settings?.saveCustomPairsOnEnd) {
      return { addedCount: 0, totalCount: getCommunityCount() };
    }
    const unsaved = (room.state.customPairs || []).filter(
      (pair) => !room.persistedPairIds.has(pair.id)
    );
    if (unsaved.length === 0) {
      return { addedCount: 0, totalCount: getCommunityCount() };
    }
    const result = communityWordStore.addPairs(unsaved);
    for (const pair of unsaved) {
      room.persistedPairIds.add(pair.id);
    }
    return result;
  }

  return {
    getRoomCount() {
      return rooms.size;
    },

    getRoomState(roomCode) {
      return rooms.get(String(roomCode || '').toUpperCase())?.state || null;
    },

    createRoom({ playerName, playerId, sessionToken }) {
      const cleanName = String(playerName ?? '').trim();
      if (!cleanName) {
        return { ok: false, error: 'Please enter your name before creating a room.' };
      }

      const roomCode = generateUniqueRoomCode(rooms);
      const resolvedId = String(playerId ?? '').trim() || `p-${Date.now()}`;
      const state = createInitialState({
        roomCode,
        hostPlayer: {
          id: resolvedId,
          name: cleanName,
          sessionToken: sessionToken ?? null,
        },
      });

      const now = Date.now();
      rooms.set(roomCode, {
        state,
        voiceJoinedIds: new Set(),
        persistedPairIds: new Set(),
        createdAt: now,
        lastActivityAt: now,
      });

      return {
        ok: true,
        roomCode,
        playerId: resolvedId,
        view: getViewForPlayer(state, resolvedId, {
          communityWordCount: getCommunityCount(),
        }),
      };
    },

    joinRoom({ roomCode, playerName, playerId, sessionToken }) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const cleanName = String(playerName ?? '').trim();
      const room = rooms.get(cleanCode);

      if (!room) {
        return { ok: false, error: `Room "${cleanCode}" was not found.` };
      }

      const requestedId = String(playerId ?? '').trim() || `p-${Date.now()}`;
      const res = applyAction(room.state, requestedId, {
        type: 'JOIN_PLAYER',
        payload: {
          player: {
            id: requestedId,
            name: cleanName,
            sessionToken: sessionToken ?? null,
          },
        },
      });

      if (!res.ok) {
        return { ok: false, error: res.error };
      }

      room.state = res.nextState;
      touch(room);

      const joinedPlayer = room.state.players.find(
        (p) =>
          p.id === requestedId ||
          (sessionToken && p.sessionToken && p.sessionToken === sessionToken)
      );
      const resolvedId = joinedPlayer.id;

      return {
        ok: true,
        roomCode: cleanCode,
        playerId: resolvedId,
        view: getViewForPlayer(room.state, resolvedId, {
          communityWordCount: getCommunityCount(),
        }),
      };
    },

    applyRoomAction(roomCode, actorId, action) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) {
        return { ok: false, error: 'Room no longer exists.' };
      }

      const res = applyAction(room.state, actorId, action, {
        communityPairs: communityWordStore ? communityWordStore.getPairs() : [],
      });
      if (!res.ok) {
        return { ok: false, error: res.error };
      }

      room.state = res.nextState;
      // Sync voice roster if a player was removed by Host
      const activeIds = new Set(room.state.players.map((p) => p.id));
      for (const vid of room.voiceJoinedIds) {
        if (!activeIds.has(vid)) room.voiceJoinedIds.delete(vid);
      }
      if (room.state.phase === 'GAME_OVER') {
        persistRoomCustomPairs(room, { force: false });
      }
      touch(room);
      return { ok: true, state: room.state };
    },

    setPlayerConnected(roomCode, playerId, connected) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) return { ok: false };

      if (!connected) {
        room.voiceJoinedIds.delete(playerId);
      }

      const host = room.state.players.find((p) => p.isHost);
      const actorId = host ? host.id : playerId;
      const res = applyAction(room.state, actorId, {
        type: 'SET_PLAYER_CONNECTED',
        payload: { playerId, connected: Boolean(connected) },
      });

      if (!res.ok) return { ok: false };
      room.state = res.nextState;
      if (!connected && !room.state.players.some((p) => p.connected)) {
        persistRoomCustomPairs(room, { force: false });
      }
      touch(room);
      return { ok: true, state: room.state };
    },

    setVoiceJoined(roomCode, playerId, joined) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) return [];

      if (joined) {
        room.voiceJoinedIds.add(playerId);
      } else {
        room.voiceJoinedIds.delete(playerId);
      }
      touch(room);
      return this.getVoiceRoster(cleanCode);
    },

    getVoiceRoster(roomCode) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) return [];

      const roster = [];
      for (const pid of room.voiceJoinedIds) {
        const player = room.state.players.find((p) => p.id === pid);
        if (player) {
          roster.push({ playerId: pid, peerId: pid, name: player.name });
        }
      }
      return roster;
    },

    leaveRoom(roomCode, playerId) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) return { ok: false, deleted: true };

      room.voiceJoinedIds.delete(playerId);
      const leaving = room.state.players.find((p) => p.id === playerId);
      if (!leaving) return { ok: false, deleted: false };

      if (!leaving.isHost) {
        const host = room.state.players.find((p) => p.isHost);
        const res = applyAction(room.state, host ? host.id : playerId, {
          type: 'REMOVE_PLAYER',
          payload: { targetId: playerId },
        });
        if (res.ok) {
          room.state = res.nextState;
          touch(room);
        }
        return { ok: true, deleted: false };
      }

      const remaining = room.state.players.filter((p) => p.id !== playerId);
      if (remaining.length === 0) {
        persistRoomCustomPairs(room, { force: false });
        rooms.delete(cleanCode);
        return { ok: true, deleted: true };
      }

      const nextHost = remaining.find((p) => p.connected) || remaining[0];
      const promotedPlayers = room.state.players.map((p) => {
        if (p.id === nextHost.id) return { ...p, isHost: true };
        if (p.id === playerId) return { ...p, isHost: false };
        return p;
      });
      const nextStateBase = { ...room.state, players: promotedPlayers };
      const res = applyAction(nextStateBase, nextHost.id, {
        type: 'REMOVE_PLAYER',
        payload: { targetId: playerId },
      });
      room.state = res.ok
        ? res.nextState
        : { ...nextStateBase, players: promotedPlayers.filter((p) => p.id !== playerId) };
      touch(room);
      return { ok: true, deleted: false, newHostId: nextHost.id };
    },

    buildChatMessage(roomCode, senderId, rawText) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) return null;

      const text = String(rawText ?? '').trim().slice(0, 300);
      if (!text) return null;

      const sender = room.state.players.find((p) => p.id === senderId);
      if (!sender) return null;

      touch(room);
      return {
        id: `msg-${msgSeq++}`,
        senderId,
        senderName: sender.name,
        text,
        timestamp: Date.now(),
      };
    },

    saveRoomCustomPairs(roomCode, actorId) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) {
        return { ok: false, error: 'Room no longer exists.' };
      }
      const actor = room.state.players.find((p) => p.id === actorId);
      if (!actor?.isHost) {
        return {
          ok: false,
          error: 'Only the host can save room custom words to the server bank.',
        };
      }
      if ((room.state.customPairs || []).length === 0) {
        return { ok: false, error: 'No custom word pairs in this room to save.' };
      }
      const result = persistRoomCustomPairs(room, { force: true });
      touch(room);
      return { ok: true, ...result };
    },

    getCommunityWordCount() {
      return getCommunityCount();
    },

    getPlayerViews(roomCode) {
      const cleanCode = String(roomCode ?? '').trim().toUpperCase();
      const room = rooms.get(cleanCode);
      if (!room) return [];

      const communityWordCount = getCommunityCount();
      return room.state.players.map((p) => ({
        playerId: p.id,
        view: getViewForPlayer(room.state, p.id, { communityWordCount }),
      }));
    },

    cleanupInactiveRooms(maxIdleMs = 2 * 60 * 60 * 1000) {
      const now = Date.now();
      let removed = 0;
      for (const [code, room] of rooms.entries()) {
        const anyConnected = room.state.players.some((p) => p.connected);
        if (!anyConnected && now - room.lastActivityAt > maxIdleMs) {
          persistRoomCustomPairs(room, { force: false });
          rooms.delete(code);
          removed += 1;
        }
      }
      return removed;
    },
  };
}
