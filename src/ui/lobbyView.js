/**
 * Renders the Spy Guy Home (Create / Join) screen and Room Lobby screen.
 */

import { WORD_CATEGORIES } from '../engine/wordBank.js';
import { CLUE_MODES, validateRoleDistribution } from '../engine/stateMachine.js';

const SAVED_PAIRS_KEY = 'spyguy_saved_custom_pairs';
const VOICE_TURN_KEY = 'spyguy_voice_turn_config';

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function loadSavedVoiceTurnConfig() {
  try {
    const raw = localStorage.getItem(VOICE_TURN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.urls ? parsed : null;
  } catch {
    return null;
  }
}

export function saveVoiceTurnConfig(cfg) {
  try {
    if (!cfg || !cfg.urls) localStorage.removeItem(VOICE_TURN_KEY);
    else localStorage.setItem(VOICE_TURN_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

function loadSavedPairsFromStorage() {
  try {
    const raw = localStorage.getItem(SAVED_PAIRS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function savePairsToStorage(pairs) {
  try {
    localStorage.setItem(SAVED_PAIRS_KEY, JSON.stringify(pairs));
  } catch {
    // ignore
  }
}

export function renderHomeScreen(
  container,
  { initialRoomCode = '', initialName = '', isBusy = false, onCreate, onJoin, onShowRules, onNotify }
) {
  const savedTurn = loadSavedVoiceTurnConfig();

  container.innerHTML = `
    <section class="card hero-card">
      <div class="hero-top">
        <span class="badge badge-accent">Social Deduction • 3–12 Players</span>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-rules">How to Play</button>
      </div>
      <h1>Spy Guy</h1>
      <p class="muted">
        Describe your secret word without giving it away. Spot the Spy (and Mr. White)
        before they blend in or guess the word!
      </p>

      <div class="field">
        <label for="input-player-name">Your Display Name</label>
        <input
          id="input-player-name"
          type="text"
          maxlength="24"
          placeholder="e.g. Alex"
          value="${escapeHtml(initialName)}"
          ${isBusy ? 'disabled' : ''}
        />
      </div>

      <div class="home-actions">
        <div class="panel">
          <h3>Host a New Room</h3>
          <p class="muted small">Generate a 5-character room code and invite friends.</p>
          <button type="button" class="btn btn-primary btn-full" id="btn-create-room" ${isBusy ? 'disabled' : ''}>
            ${isBusy ? 'Connecting...' : 'Create Room'}
          </button>
        </div>

        <form class="panel" id="form-join-room">
          <h3>Join a Room</h3>
          <div class="field">
            <label for="input-room-code">Room Code</label>
            <input
              id="input-room-code"
              type="text"
              maxlength="8"
              placeholder="e.g. K7M4P"
              value="${escapeHtml(initialRoomCode)}"
              style="text-transform: uppercase; letter-spacing: 0.12em; font-weight: 700;"
              ${isBusy ? 'disabled' : ''}
            />
          </div>
          <button type="submit" class="btn btn-secondary btn-full" id="btn-join-room" ${isBusy ? 'disabled' : ''}>
            ${isBusy ? 'Joining...' : 'Join Room'}
          </button>
        </form>
      </div>

      <details class="panel" style="margin-top: 14px;">
        <summary style="cursor: pointer; font-weight: 600; font-size: 0.9rem;">
          Optional Voice TURN Relay (only for voice chat on strict mobile data)
        </summary>
        <p class="muted small" style="margin: 8px 0;">
          Game rooms, clues, voting, and Webchat always work over WebSockets. If built-in voice
          calls need a relay across mobile networks, paste a TURN server here.
        </p>
        <div class="field-row">
          <div class="field">
            <label for="input-turn-url">TURN URL</label>
            <input id="input-turn-url" type="text" placeholder="turn:standard.relay.metered.ca:443?transport=tcp" value="${escapeHtml(savedTurn?.urls || '')}" />
          </div>
          <div class="field">
            <label for="input-turn-user">Username</label>
            <input id="input-turn-user" type="text" placeholder="optional" value="${escapeHtml(savedTurn?.username || '')}" />
          </div>
        </div>
        <div class="field">
          <label for="input-turn-pass">Credential / Password</label>
          <input id="input-turn-pass" type="text" placeholder="optional" value="${escapeHtml(savedTurn?.credential || '')}" />
        </div>
        <div style="display: flex; gap: 8px;">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-save-turn">Save Relay</button>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-clear-turn">Clear</button>
        </div>
      </details>
    </section>
  `;

  const nameInput = container.querySelector('#input-player-name');
  const codeInput = container.querySelector('#input-room-code');

  container.querySelector('#btn-save-turn').addEventListener('click', () => {
    const urls = container.querySelector('#input-turn-url').value.trim();
    const username = container.querySelector('#input-turn-user').value.trim();
    const credential = container.querySelector('#input-turn-pass').value.trim();
    if (!urls) {
      onNotify?.('Enter a TURN URL first (or click Clear).', true);
      return;
    }
    saveVoiceTurnConfig({ urls, username, credential });
    onNotify?.('Voice TURN relay saved for this browser!');
  });

  container.querySelector('#btn-clear-turn').addEventListener('click', () => {
    saveVoiceTurnConfig(null);
    container.querySelector('#input-turn-url').value = '';
    container.querySelector('#input-turn-user').value = '';
    container.querySelector('#input-turn-pass').value = '';
    onNotify?.('Voice TURN relay cleared.');
  });

  container.querySelector('#btn-rules').addEventListener('click', () => onShowRules?.());
  container.querySelector('#btn-create-room').addEventListener('click', () => {
    onCreate(nameInput.value.trim());
  });
  container.querySelector('#form-join-room').addEventListener('submit', (e) => {
    e.preventDefault();
    onJoin(codeInput.value.trim().toUpperCase(), nameInput.value.trim());
  });
}

export function renderLobbyScreen(
  container,
  { publicState, privateState, onDispatch, onLeave, onNotify, onShowRules, onSaveCustomToServer }
) {
  const me = publicState.players.find((p) => p.id === privateState.playerId);
  const isHost = Boolean(me?.isHost);
  const { settings, players, roomCode, customWordCount } = publicState;
  const communityWordCount = Number(publicState.communityWordCount) || 0;

  const dist = validateRoleDistribution(
    players.length,
    settings.spyCount,
    settings.mrWhiteEnabled
  );
  const normalizedCategory = settings.category.toLowerCase();
  const customDeckEmpty = normalizedCategory === 'custom' && customWordCount === 0;
  const communityDeckEmpty =
    normalizedCategory === 'community' && communityWordCount === 0;
  const canStart = isHost && dist.ok && !customDeckEmpty && !communityDeckEmpty;

  let startHint = '';
  if (!dist.ok) {
    startHint = dist.error;
  } else if (customDeckEmpty) {
    startHint = 'Add at least 1 custom word pair or switch Word Category.';
  } else if (communityDeckEmpty) {
    startHint = 'No saved server custom pairs yet. Save custom words or switch Word Category.';
  } else {
    startHint = `Ready: ${dist.civilianCount} Civilian(s), ${dist.spyCount} Spy(s)${
      dist.mrWhiteCount ? ', 1 Mr. White' : ''
    }.`;
  }

  const savedLocalPairs = loadSavedPairsFromStorage();
  const categoryOptions = [
    'all',
    'all-community',
    'community',
    'built-in',
    'custom',
    ...WORD_CATEGORIES,
  ];

  container.innerHTML = `
    <section class="lobby-layout">
      <div class="card lobby-header-card">
        <div class="lobby-title-row">
          <div>
            <span class="muted small">ROOM CODE</span>
            <div class="room-code-display">${escapeHtml(roomCode)}</div>
          </div>
          <div class="lobby-header-actions">
            ${
              typeof navigator !== 'undefined' && navigator.share
                ? '<button type="button" class="btn btn-primary btn-sm" id="btn-share-invite">Share Invite</button>'
                : ''
            }
            <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-invite">Copy Invite Link</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-lobby-rules">Rules</button>
            <button type="button" class="btn btn-danger-ghost btn-sm" id="btn-leave-room">Leave</button>
          </div>
        </div>
      </div>

      <div class="lobby-grid">
        <div class="card">
          <div class="card-head">
            <h2>Players (${players.length}/12)</h2>
            <span class="badge">${isHost ? 'You are Host' : 'Waiting for Host'}</span>
          </div>
          <ul class="player-list">
            ${players
              .map((p) => {
                const isMe = p.id === privateState.playerId;
                return `
                  <li class="player-item ${p.connected ? '' : 'is-offline'}">
                    <div class="player-main">
                      <span class="status-dot ${p.connected ? 'dot-online' : 'dot-offline'}"></span>
                      <span class="player-name">${escapeHtml(p.name)}</span>
                      ${p.isHost ? '<span class="badge badge-accent">Host</span>' : ''}
                      ${isMe ? '<span class="badge">You</span>' : ''}
                      ${!p.connected ? '<span class="badge badge-warn">Offline</span>' : ''}
                    </div>
                    ${
                      isHost && !p.isHost
                        ? `<button type="button" class="btn btn-ghost btn-xs" data-remove-player="${escapeHtml(p.id)}">Remove</button>`
                        : ''
                    }
                  </li>
                `;
              })
              .join('')}
          </ul>
        </div>

        <div class="card">
          <div class="card-head">
            <h2>Game Settings</h2>
            ${!isHost ? '<span class="muted small">Host controls</span>' : ''}
          </div>

          <div class="settings-form">
            <div class="field-row">
              <div class="field">
                <label for="set-spy-count">Spies</label>
                <select id="set-spy-count" ${isHost ? '' : 'disabled'}>
                  ${[0, 1, 2, 3, 4]
                    .map(
                      (n) =>
                        `<option value="${n}" ${settings.spyCount === n ? 'selected' : ''}>${n}</option>`
                    )
                    .join('')}
                </select>
              </div>

              <div class="field">
                <label for="set-clue-mode">Clue Mode</label>
                <select id="set-clue-mode" ${isHost ? '' : 'disabled'}>
                  <option value="${CLUE_MODES.BOTH}" ${settings.clueMode === CLUE_MODES.BOTH ? 'selected' : ''}>Text + Voice</option>
                  <option value="${CLUE_MODES.TEXT}" ${settings.clueMode === CLUE_MODES.TEXT ? 'selected' : ''}>Text Only</option>
                  <option value="${CLUE_MODES.VOICE}" ${settings.clueMode === CLUE_MODES.VOICE ? 'selected' : ''}>Voice Only</option>
                </select>
              </div>
            </div>

            <div class="field">
              <label for="set-category">Word Category</label>
              <select id="set-category" ${isHost ? '' : 'disabled'}>
                ${categoryOptions
                  .map((cat) => {
                    const label =
                      cat === 'all'
                        ? `All (Built-in + ${customWordCount} Custom)`
                        : cat === 'all-community'
                        ? `All + Server Saved (${communityWordCount} Saved)`
                        : cat === 'community'
                        ? `Server Saved Words Only (${communityWordCount})`
                        : cat === 'built-in'
                        ? 'Built-in Database Only'
                        : cat === 'custom'
                        ? `Custom Words Only (${customWordCount})`
                        : cat;
                    const selected =
                      settings.category.toLowerCase() === cat.toLowerCase() ? 'selected' : '';
                    return `<option value="${escapeHtml(cat)}" ${selected}>${escapeHtml(label)}</option>`;
                  })
                  .join('')}
              </select>
            </div>

            <label class="checkbox-row">
              <input type="checkbox" id="set-mr-white" ${settings.mrWhiteEnabled ? 'checked' : ''} ${
                isHost ? '' : 'disabled'
              } />
              <span>Include Mr. White <span class="muted small">(4+ players)</span></span>
            </label>

            <label class="checkbox-row">
              <input type="checkbox" id="set-spy-knows-role" ${settings.spyKnowsRole ? 'checked' : ''} ${
                isHost ? '' : 'disabled'
              } />
              <span>Spies know they are Spies <span class="muted small">(Spies get word + role)</span></span>
            </label>

            <label class="checkbox-row">
              <input type="checkbox" id="set-self-vote" ${settings.allowSelfVote ? 'checked' : ''} ${
                isHost ? '' : 'disabled'
              } />
              <span>Allow self-voting</span>
            </label>

            <label class="checkbox-row">
              <input type="checkbox" id="set-non-submitter" ${
                settings.preferNonSubmitterCustomPairs ? 'checked' : ''
              } ${isHost ? '' : 'disabled'} />
              <span>Avoid custom pairs submitted by active players</span>
            </label>

            <label class="checkbox-row">
              <input type="checkbox" id="set-save-custom-end" ${
                settings.saveCustomPairsOnEnd ? 'checked' : ''
              } ${isHost ? '' : 'disabled'} />
              <span>Save room custom words to server bank before room ends</span>
            </label>
          </div>

          <div class="start-box">
            <p class="small ${dist.ok && !customDeckEmpty && !communityDeckEmpty ? 'text-ok' : 'text-warn'}">${escapeHtml(
    startHint
  )}</p>
            ${
              isHost
                ? `<button type="button" class="btn btn-primary btn-full" id="btn-start-game" ${
                    canStart ? '' : 'disabled'
                  }>Start Game</button>`
                : ''
            }
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>Custom Player Words</h2>
          <span class="badge">${customWordCount} pair(s) in room deck</span>
        </div>
        <p class="muted small">
          Add your own secret word pairs! Other players cannot see what you submit here.
        </p>

        <form class="custom-pair-form" id="form-add-custom-pair">
          <input id="input-word-a" type="text" maxlength="40" placeholder="Word A (e.g. Biryani)" required />
          <input id="input-word-b" type="text" maxlength="40" placeholder="Word B (e.g. Pulao)" required />
          <button type="submit" class="btn btn-secondary">Add Pair</button>
        </form>

        <div class="custom-pair-toolbar">
          <button type="button" class="btn btn-ghost btn-xs" id="btn-save-local" ${
            privateState.myCustomPairs.length === 0 ? 'disabled' : ''
          }>Save My Pairs to Browser</button>
          <button type="button" class="btn btn-ghost btn-xs" id="btn-load-local" ${
            savedLocalPairs.length === 0 ? 'disabled' : ''
          }>Load Saved (${savedLocalPairs.length})</button>
          ${
            isHost && typeof onSaveCustomToServer === 'function'
              ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-save-custom-server" ${
                  customWordCount === 0 ? 'disabled' : ''
                }>Save Room Words to Server (${customWordCount})</button>`
              : ''
          }
        </div>

        ${
          privateState.myCustomPairs.length > 0
            ? `<ul class="custom-pair-list">
                ${privateState.myCustomPairs
                  .map(
                    (pair) => `
                  <li class="custom-pair-item">
                    <span><strong>${escapeHtml(pair.wordA)}</strong> / <strong>${escapeHtml(pair.wordB)}</strong></span>
                    <button type="button" class="btn btn-ghost btn-xs" data-remove-pair="${escapeHtml(pair.id)}">Remove</button>
                  </li>`
                  )
                  .join('')}
              </ul>`
            : '<p class="muted small">You have not added any custom pairs in this room yet.</p>'
        }
      </div>
    </section>
  `;

  const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(
    roomCode
  )}`;

  container.querySelector('#btn-share-invite')?.addEventListener('click', async () => {
    try {
      await navigator.share({
        title: 'Join my Spy Guy room!',
        text: `Room code: ${roomCode}`,
        url: inviteUrl,
      });
    } catch {
      // User cancelled share
    }
  });

  container.querySelector('#btn-copy-invite').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      onNotify?.(`Copied invite link for room ${roomCode}!`);
    } catch {
      onNotify?.(`Share this link: ${inviteUrl}`);
    }
  });

  container.querySelector('#btn-lobby-rules').addEventListener('click', () => onShowRules?.());
  container.querySelector('#btn-leave-room').addEventListener('click', () => onLeave?.());

  container.querySelectorAll('[data-remove-player]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onDispatch({
        type: 'REMOVE_PLAYER',
        payload: { targetId: btn.dataset.removePlayer },
      });
    });
  });

  if (isHost) {
    const syncSetting = (patch) => onDispatch({ type: 'UPDATE_SETTINGS', payload: patch });
    container.querySelector('#set-spy-count').addEventListener('change', (e) => {
      syncSetting({ spyCount: Number(e.target.value) });
    });
    container.querySelector('#set-clue-mode').addEventListener('change', (e) => {
      syncSetting({ clueMode: e.target.value });
    });
    container.querySelector('#set-category').addEventListener('change', (e) => {
      syncSetting({ category: e.target.value });
    });
    container.querySelector('#set-mr-white').addEventListener('change', (e) => {
      syncSetting({ mrWhiteEnabled: e.target.checked });
    });
    container.querySelector('#set-spy-knows-role').addEventListener('change', (e) => {
      syncSetting({ spyKnowsRole: e.target.checked });
    });
    container.querySelector('#set-self-vote').addEventListener('change', (e) => {
      syncSetting({ allowSelfVote: e.target.checked });
    });
    container.querySelector('#set-non-submitter').addEventListener('change', (e) => {
      syncSetting({ preferNonSubmitterCustomPairs: e.target.checked });
    });
    container.querySelector('#set-save-custom-end').addEventListener('change', (e) => {
      syncSetting({ saveCustomPairsOnEnd: e.target.checked });
    });
    container.querySelector('#btn-save-custom-server')?.addEventListener('click', () => {
      onSaveCustomToServer?.();
    });
    container.querySelector('#btn-start-game').addEventListener('click', () => {
      onDispatch({ type: 'START_GAME' });
    });
  }

  container.querySelector('#form-add-custom-pair').addEventListener('submit', (e) => {
    e.preventDefault();
    const wordA = container.querySelector('#input-word-a').value;
    const wordB = container.querySelector('#input-word-b').value;
    onDispatch({ type: 'ADD_CUSTOM_PAIR', payload: { wordA, wordB } });
  });

  container.querySelectorAll('[data-remove-pair]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onDispatch({
        type: 'REMOVE_CUSTOM_PAIR',
        payload: { pairId: btn.dataset.removePair },
      });
    });
  });

  container.querySelector('#btn-save-local').addEventListener('click', () => {
    const pairsToSave = privateState.myCustomPairs.map((p) => ({
      wordA: p.wordA,
      wordB: p.wordB,
    }));
    savePairsToStorage(pairsToSave);
    onNotify?.(`Saved ${pairsToSave.length} custom pair(s) to this browser.`);
  });

  container.querySelector('#btn-load-local').addEventListener('click', () => {
    const stored = loadSavedPairsFromStorage();
    for (const pair of stored) {
      onDispatch({
        type: 'ADD_CUSTOM_PAIR',
        payload: { wordA: pair.wordA, wordB: pair.wordB },
      });
    }
    onNotify?.(`Added ${stored.length} saved pair(s) to the room deck.`);
  });
}
