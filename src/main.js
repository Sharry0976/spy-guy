/**
 * Spy Guy — Full-Stack WebSocket Application Bootstrap.
 */

import { WebSocketAdapter } from './network/wsAdapter.js';
import { PHASES } from './engine/stateMachine.js';
import { renderHomeScreen, renderLobbyScreen } from './ui/lobbyView.js';
import { renderGameScreen } from './ui/gameView.js';
import { createChatPanel } from './ui/chatPanel.js';
import {
  showRulesModal,
  showMrWhiteGuessModal,
  showNoticeModal,
} from './ui/modalView.js';
import { createVoiceController } from './ui/voiceControls.js';

const NAME_STORAGE_KEY = 'spyguy_display_name';

const appRoot = document.getElementById('app-root');
const statusEl = document.getElementById('connection-status');
const toastContainer = document.getElementById('toast-container');
const modalRoot = document.getElementById('modal-root');

const adapter = new WebSocketAdapter();

let currentView = null;
let isBusy = false;
let initialRoomCode = new URLSearchParams(window.location.search).get('room') || '';
let lastPromptedMrWhiteRound = null;

const chatPanel = createChatPanel({
  onSendChat: (text) => adapter.sendChat(text),
});

const voiceController = createVoiceController({
  adapter,
  onNotify: (msg, isErr) => showToast(msg, Boolean(isErr)),
});

function getSavedName() {
  try {
    return sessionStorage.getItem(NAME_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function saveName(name) {
  try {
    sessionStorage.setItem(NAME_STORAGE_KEY, name);
  } catch {
    // ignore
  }
}

function showToast(message, isError = false) {
  const toast = document.createElement('div');
  toast.className = `toast ${isError ? 'is-error' : ''}`;
  toast.textContent = message;
  toastContainer.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

function setStatusBadge(text, variant = '') {
  statusEl.textContent = text;
  statusEl.className = `status-pill ${variant}`.trim();
}

function ensureRoomWorkspace() {
  let workspace = appRoot.querySelector('.room-workspace');
  if (!workspace) {
    appRoot.innerHTML = `
      <div id="voice-bar-slot" class="voice-bar-slot"></div>
      <div class="room-workspace">
        <div id="main-view-slot"></div>
        <div id="chat-slot"></div>
      </div>
    `;
    workspace = appRoot.querySelector('.room-workspace');
  }
  return {
    voiceSlot: appRoot.querySelector('#voice-bar-slot'),
    mainSlot: workspace.querySelector('#main-view-slot'),
    chatSlot: workspace.querySelector('#chat-slot'),
  };
}

function render() {
  if (!currentView) {
    chatPanel.clear();
    voiceController.leaveVoice({ notifyAdapter: false });
    lastPromptedMrWhiteRound = null;
    renderHomeScreen(appRoot, {
      initialRoomCode,
      initialName: getSavedName(),
      isBusy,
      onCreate: handleCreateRoom,
      onJoin: handleJoinRoom,
      onShowRules: () => showRulesModal(modalRoot),
      onNotify: (msg, isErr) => showToast(msg, Boolean(isErr)),
    });
    return;
  }

  const { publicState, privateState } = currentView;
  const { voiceSlot, mainSlot, chatSlot } = ensureRoomWorkspace();
  voiceController.mount(voiceSlot);
  chatPanel.mount(chatSlot, privateState.playerId);

  if (publicState.phase === PHASES.LOBBY) {
    lastPromptedMrWhiteRound = null;
    renderLobbyScreen(mainSlot, {
      publicState,
      privateState,
      onDispatch: (action) => adapter.dispatch(action),
      onLeave: handleLeaveRoom,
      onNotify: (msg) => showToast(msg, false),
      onShowRules: () => showRulesModal(modalRoot),
      onSaveCustomToServer: () => adapter.saveCustomPairsToServer(),
    });
    return;
  }

  renderGameScreen(mainSlot, {
    publicState,
    privateState,
    onDispatch: (action) => adapter.dispatch(action),
    onLeave: handleLeaveRoom,
    onShowRules: () => showRulesModal(modalRoot),
    onSaveCustomToServer: () => adapter.saveCustomPairsToServer(),
  });

  if (
    publicState.phase === PHASES.MR_WHITE_GUESS &&
    publicState.mrWhiteGuessPlayerId === privateState.playerId &&
    lastPromptedMrWhiteRound !== publicState.round
  ) {
    lastPromptedMrWhiteRound = publicState.round;
    const aliveCount = publicState.players.filter((p) => p.isAlive && !p.isSpectator).length;
    showMrWhiteGuessModal(modalRoot, {
      isShowdown: aliveCount === 2,
      onSubmit: (guess) =>
        adapter.dispatch({ type: 'SUBMIT_MR_WHITE_GUESS', payload: { guess } }),
    });
  }
}

async function handleCreateRoom(playerName) {
  if (!playerName) {
    showToast('Please enter your display name.', true);
    return;
  }
  saveName(playerName);
  isBusy = true;
  render();
  try {
    const { roomCode } = await adapter.createRoom(playerName);
    window.history.replaceState({}, '', `?room=${encodeURIComponent(roomCode)}`);
    showToast(`Room ${roomCode} created!`);
  } catch (err) {
    showToast(err.message, true);
    setStatusBadge('Not in a room');
  } finally {
    isBusy = false;
    render();
  }
}

async function handleJoinRoom(roomCode, playerName) {
  if (!playerName) {
    showToast('Please enter your display name.', true);
    return;
  }
  if (!roomCode) {
    showToast('Please enter a room code.', true);
    return;
  }
  saveName(playerName);
  isBusy = true;
  render();
  try {
    await adapter.joinRoom(roomCode, playerName);
    window.history.replaceState({}, '', `?room=${encodeURIComponent(roomCode)}`);
    showToast(`Joined room ${roomCode}!`);
  } catch (err) {
    showToast(err.message, true);
    setStatusBadge('Not in a room');
  } finally {
    isBusy = false;
    render();
  }
}

function handleLeaveRoom() {
  voiceController.leaveVoice({ notifyAdapter: false });
  adapter.disconnect();
  currentView = null;
  initialRoomCode = '';
  window.history.replaceState({}, '', window.location.pathname);
  setStatusBadge('Not in a room');
  render();
}

adapter.on('state', (view) => {
  currentView = view;
  render();
});

adapter.on('chat', (message) => {
  chatPanel.addMessage(message);
});

adapter.on('error', ({ message }) => {
  showToast(message, true);
});

adapter.on('custom-pairs-saved', ({ addedCount, totalCount }) => {
  showToast(
    addedCount > 0
      ? `Saved ${addedCount} custom pair(s) to server bank (${totalCount} total)!`
      : `All room custom pairs were already saved (${totalCount} in server bank).`
  );
});

adapter.on('status', (info) => {
  if (info.status === 'connected') {
    setStatusBadge(`Room ${info.roomCode} (${info.isHost ? 'Host' : 'Player'})`, 'is-connected');
  } else if (info.status === 'connecting' || info.status === 'reconnecting') {
    setStatusBadge(info.message || 'Connecting...');
  } else if (info.hostDisconnected) {
    setStatusBadge('Room ended', 'is-error');
    showNoticeModal(modalRoot, {
      title: 'Room Ended',
      message: info.message || 'Room closed.',
      onConfirm: handleLeaveRoom,
    });
  } else if (info.status === 'disconnected') {
    setStatusBadge(info.message || 'Disconnected (Tap to retry)', 'is-error');
  }
});

statusEl.addEventListener('click', () => {
  if (statusEl.classList.contains('is-error') || statusEl.textContent.includes('Reconnect')) {
    adapter.reconnectNow?.();
  }
});

render();
