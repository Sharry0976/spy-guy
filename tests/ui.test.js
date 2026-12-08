/**
 * [Step 3 — Core Gameplay UI & Webchat]
 * Browser DOM integration tests for gameView.js, chatPanel.js, and modalView.js.
 */

import { createInitialState, applyAction } from '../src/engine/gameEngine.js';
import { getViewForPlayer } from '../src/engine/projections.js';
import { renderGameScreen } from '../src/ui/gameView.js';
import { renderLobbyScreen } from '../src/ui/lobbyView.js';
import { createChatPanel } from '../src/ui/chatPanel.js';
import { showRulesModal, closeModal } from '../src/ui/modalView.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

export function runAllUiTests() {
  const results = [];
  const test = (name, fn) => {
    try {
      fn();
      results.push({ name, passed: true });
    } catch (err) {
      results.push({ name, passed: false, error: err.message });
    }
  };

  const gameContainer = document.getElementById('sandbox-game');
  const chatContainer = document.getElementById('sandbox-chat');
  const modalContainer = document.getElementById('sandbox-modal');

  let state = createInitialState({
    roomCode: 'UI999',
    hostPlayer: { id: 'p1', name: 'Alex' },
    settings: { category: 'Food', spyCount: 1, mrWhiteEnabled: false, clueMode: 'both' },
  });
  state = applyAction(state, 'p2', { type: 'JOIN_PLAYER', payload: { player: { id: 'p2', name: 'Bob' } } }).nextState;
  state = applyAction(state, 'p3', { type: 'JOIN_PLAYER', payload: { player: { id: 'p3', name: 'Cara' } } }).nextState;
  state = applyAction(state, 'p1', { type: 'START_GAME' }, { rng: () => 0 }).nextState;

  test('GameView: DEAL_WORDS renders Press & Hold card and Ready button', () => {
    const view = getViewForPlayer(state, 'p1');
    let dispatched = null;
    renderGameScreen(gameContainer, {
      ...view,
      onDispatch: (a) => (dispatched = a),
    });

    const peekBtn = gameContainer.querySelector('#btn-deal-peek');
    const peekLabel = gameContainer.querySelector('#deal-peek-label');
    assert(peekBtn && peekLabel, 'Deal peek card missing');
    peekBtn.dispatchEvent(new PointerEvent('pointerdown'));
    assert(peekLabel.textContent === view.privateState.word, 'Pointerdown should reveal secret word');
    peekBtn.dispatchEvent(new PointerEvent('pointerup'));
    assert(peekLabel.textContent.includes('Hold'), 'Pointerup should hide word');

    gameContainer.querySelector('#btn-player-ready').click();
    assert(dispatched?.type === 'PLAYER_READY', 'Ready button dispatches PLAYER_READY');
  });

  test('GameView: CLUES renders Turn Banner and blocks secret word leak in UI', () => {
    for (const pid of ['p1', 'p2', 'p3']) {
      state = applyAction(state, pid, { type: 'PLAYER_READY' }).nextState;
    }
    const activeId = state.turnOrder[0];
    const view = getViewForPlayer(state, activeId);
    renderGameScreen(gameContainer, { ...view, onDispatch: () => {} });

    const input = gameContainer.querySelector('#input-clue-text');
    const warn = gameContainer.querySelector('#clue-leak-warning');
    const submitBtn = gameContainer.querySelector('#btn-submit-clue');
    assert(input && warn && submitBtn, 'Clue controls missing');

    input.value = `My word is ${view.privateState.word}`;
    input.dispatchEvent(new Event('input'));
    assert(!warn.hidden && submitBtn.disabled, 'Leak warning should show and disable submit');
  });

  test('ChatPanel: preserves typed draft when new messages arrive', () => {
    let sentText = null;
    const chat = createChatPanel({ onSendChat: (t) => (sentText = t) });
    chat.mount(chatContainer, 'p1');

    const input = chatContainer.querySelector('#input-chat-text');
    input.value = 'Draft message';
    chat.addMessage({ id: 'm1', senderId: 'p2', senderName: 'Bob', text: 'Hi!', timestamp: Date.now() });

    assert(chatContainer.querySelector('#input-chat-text').value === 'Draft message', 'Draft lost on message');
    assert(chatContainer.textContent.includes('Bob') && chatContainer.textContent.includes('Hi!'));

    chatContainer.querySelector('#form-chat-send').dispatchEvent(new Event('submit', { cancelable: true }));
    assert(sentText === 'Draft message', 'Chat submit callback failed');
  });

  test('ModalView: Rules modal opens and closes cleanly', () => {
    showRulesModal(modalContainer);
    assert(!modalContainer.hidden && modalContainer.textContent.includes('Civilians'));
    closeModal(modalContainer);
    assert(modalContainer.hidden);
  });

  // [Step 5 — Spoken Clue Text Capture] Spoken transcript UI shows only in CLUES and persists into DISCUSSION_VOTE Clue Log
  test('GameView: Spoken clue transcript captures during CLUES and displays during DISCUSSION_VOTE', () => {
    const activeId = state.turnOrder[state.currentTurnIndex];
    const view = getViewForPlayer(state, activeId);
    let dispatched = null;
    renderGameScreen(gameContainer, {
      ...view,
      onDispatch: (a) => (dispatched = a),
    });

    const spokenInput = gameContainer.querySelector('#input-spoken-transcript');
    const finishBtn = gameContainer.querySelector('#btn-finish-spoken');
    assert(spokenInput && finishBtn, 'Spoken clue capture UI missing during CLUES');

    spokenInput.value = 'Hot morning beverage';
    finishBtn.click();
    assert(
      dispatched?.type === 'END_SPOKEN_TURN' &&
        dispatched?.payload?.transcript === 'Hot morning beverage',
      'Finish Spoken Turn should dispatch transcript'
    );

    // Advance all turns to DISCUSSION_VOTE
    let cur = state;
    while (cur.phase === 'CLUES') {
      const pid = cur.turnOrder[cur.currentTurnIndex];
      cur = applyAction(cur, pid, {
        type: 'END_SPOKEN_TURN',
        payload: { transcript: 'Hot morning beverage' },
      }).nextState;
    }

    const discView = getViewForPlayer(cur, 'p1');
    renderGameScreen(gameContainer, { ...discView, onDispatch: () => {} });
    assert(
      !gameContainer.querySelector('#input-spoken-transcript'),
      'Spoken clue capture input must NOT appear during DISCUSSION_VOTE'
    );
    assert(
      gameContainer.textContent.includes('Hot morning beverage') &&
        gameContainer.textContent.includes('Spoken'),
      'Discussion Clue Log should display saved spoken clue text'
    );
  });

  test('LobbyView: Host can toggle Spies know they are Spies checkbox; disabled for non-Host', () => {
    let lobbyState = createInitialState({
      roomCode: 'LOBBY1',
      hostPlayer: { id: 'p1', name: 'Alex' },
    });
    lobbyState = applyAction(lobbyState, 'p2', {
      type: 'JOIN_PLAYER',
      payload: { player: { id: 'p2', name: 'Bob' } },
    }).nextState;

    let dispatched = null;
    renderLobbyScreen(gameContainer, {
      ...getViewForPlayer(lobbyState, 'p1'),
      onDispatch: (a) => (dispatched = a),
    });
    const hostChk = gameContainer.querySelector('#set-spy-knows-role');
    assert(hostChk && !hostChk.checked && !hostChk.disabled, 'Host checkbox should be unchecked & enabled');
    hostChk.checked = true;
    hostChk.dispatchEvent(new Event('change'));
    assert(
      dispatched?.type === 'UPDATE_SETTINGS' && dispatched?.payload?.spyKnowsRole === true,
      'Host toggling checkbox should dispatch UPDATE_SETTINGS'
    );

    renderLobbyScreen(gameContainer, {
      ...getViewForPlayer(lobbyState, 'p2'),
      onDispatch: () => {},
    });
    const guestChk = gameContainer.querySelector('#set-spy-knows-role');
    assert(guestChk && guestChk.disabled, 'Non-host checkbox should be disabled');

    // Verify backend custom word options & server save button in Lobby
    lobbyState = applyAction(lobbyState, 'p1', {
      type: 'ADD_CUSTOM_PAIR',
      payload: { wordA: 'Chai', wordB: 'Matcha' },
    }).nextState;
    let saveTriggered = false;
    renderLobbyScreen(gameContainer, {
      ...getViewForPlayer(lobbyState, 'p1', { communityWordCount: 3 }),
      onDispatch: (a) => (dispatched = a),
      onSaveCustomToServer: () => (saveTriggered = true),
    });
    const catSelect = gameContainer.querySelector('#set-category');
    assert(
      catSelect.textContent.includes('Server Saved Words Only (3)') &&
        catSelect.textContent.includes('All + Server Saved (3 Saved)'),
      'Category dropdown should include community word bank counts'
    );
    const saveEndChk = gameContainer.querySelector('#set-save-custom-end');
    assert(saveEndChk && !saveEndChk.checked, 'saveCustomPairsOnEnd checkbox should render unchecked');
    saveEndChk.checked = true;
    saveEndChk.dispatchEvent(new Event('change'));
    assert(
      dispatched?.type === 'UPDATE_SETTINGS' && dispatched?.payload?.saveCustomPairsOnEnd === true,
      'Toggling saveCustomPairsOnEnd should dispatch UPDATE_SETTINGS'
    );
    gameContainer.querySelector('#btn-save-custom-server').click();
    assert(saveTriggered === true, 'Clicking Save Room Words to Server should invoke callback');
  });

  test('GameView: Spy-aware mode reveals Spy role only to Spies on hold, keeping Civilians oblivious', () => {
    let spyAwareState = createInitialState({
      roomCode: 'SPY01',
      hostPlayer: { id: 'p1', name: 'Alex' },
      settings: { category: 'Food', spyCount: 1, mrWhiteEnabled: false, spyKnowsRole: true },
    });
    spyAwareState = applyAction(spyAwareState, 'p2', {
      type: 'JOIN_PLAYER',
      payload: { player: { id: 'p2', name: 'Bob' } },
    }).nextState;
    spyAwareState = applyAction(spyAwareState, 'p3', {
      type: 'JOIN_PLAYER',
      payload: { player: { id: 'p3', name: 'Cara' } },
    }).nextState;
    spyAwareState = applyAction(spyAwareState, 'p1', { type: 'START_GAME' }, { rng: () => 0 }).nextState;

    const spyId = Object.keys(spyAwareState.secretAssignments.rolesByPlayerId).find(
      (id) => spyAwareState.secretAssignments.rolesByPlayerId[id] === 'SPY'
    );
    const civId = Object.keys(spyAwareState.secretAssignments.rolesByPlayerId).find(
      (id) => spyAwareState.secretAssignments.rolesByPlayerId[id] === 'CIVILIAN'
    );

    const spyView = getViewForPlayer(spyAwareState, spyId);
    renderGameScreen(gameContainer, { ...spyView, onDispatch: () => {} });
    const spyBtn = gameContainer.querySelector('#btn-deal-peek');
    const spyLabel = gameContainer.querySelector('#deal-peek-label');
    spyBtn.dispatchEvent(new PointerEvent('pointerdown'));
    assert(
      spyLabel.textContent === `You are a Spy — ${spyView.privateState.word}`,
      'Spy should see Spy role + word on hold'
    );
    assert(spyBtn.classList.contains('is-spy-revealed'), 'Spy card should have .is-spy-revealed while held');
    spyBtn.dispatchEvent(new PointerEvent('pointerup'));
    assert(!spyBtn.classList.contains('is-spy-revealed'), '.is-spy-revealed should clear on release');

    const civView = getViewForPlayer(spyAwareState, civId);
    renderGameScreen(gameContainer, { ...civView, onDispatch: () => {} });
    const civBtn = gameContainer.querySelector('#btn-deal-peek');
    const civLabel = gameContainer.querySelector('#deal-peek-label');
    civBtn.dispatchEvent(new PointerEvent('pointerdown'));
    assert(civLabel.textContent === civView.privateState.word, 'Civilian should see only word');
    assert(!civBtn.classList.contains('is-spy-revealed'), 'Civilian card must not get .is-spy-revealed');
    civBtn.dispatchEvent(new PointerEvent('pointerup'));

    // Also verify Quick Peek in CLUES phase for Spy
    for (const pid of ['p1', 'p2', 'p3']) {
      spyAwareState = applyAction(spyAwareState, pid, { type: 'PLAYER_READY' }).nextState;
    }
    const clueSpyView = getViewForPlayer(spyAwareState, spyId);
    renderGameScreen(gameContainer, { ...clueSpyView, onDispatch: () => {} });
    const quickBtn = gameContainer.querySelector('#btn-quick-peek');
    const quickLabel = gameContainer.querySelector('#quick-peek-label');
    quickBtn.dispatchEvent(new PointerEvent('pointerdown'));
    assert(
      quickLabel.textContent === `You are a Spy — ${clueSpyView.privateState.word}`,
      'Quick peek should show Spy role + word in CLUES phase'
    );
    quickBtn.dispatchEvent(new PointerEvent('pointerup'));
  });

  return results;
}
