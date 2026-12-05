/**
 * Native WebRTC voice controller for Spy Guy, signaled directly through the
 * Node.js WebSocket server (no external PeerJS broker needed).
 */

import { loadSavedVoiceTurnConfig } from './lobbyView.js';

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const MAX_ICE_RETRIES = 2;
const DISCONNECTED_RESTART_MS = 4000;

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isTypingElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function serializeDescription(desc) {
  if (!desc) return null;
  return typeof desc.toJSON === 'function' ? desc.toJSON() : { type: desc.type, sdp: desc.sdp };
}

function serializeCandidate(cand) {
  if (!cand) return null;
  return typeof cand.toJSON === 'function' ? cand.toJSON() : cand;
}

function getIceServers(adapter) {
  const serverIce = adapter?.getIceServers?.();
  const baseServers =
    Array.isArray(serverIce) && serverIce.length > 0 ? [...serverIce] : [...DEFAULT_STUN_SERVERS];

  const customTurn = loadSavedVoiceTurnConfig();
  if (customTurn) {
    const alreadyHasUrl = baseServers.some((s) => s.urls === customTurn.urls);
    if (!alreadyHasUrl) {
      baseServers.push({
        urls: customTurn.urls,
        ...(customTurn.username ? { username: customTurn.username } : {}),
        ...(customTurn.credential ? { credential: customTurn.credential } : {}),
      });
    }
  }
  return baseServers;
}

export function createVoiceController({ adapter, onNotify, getUserMedia, PeerConnectionClass }) {
  const requestMic =
    getUserMedia ||
    ((constraints) => {
      if (!navigator.mediaDevices?.getUserMedia) {
        return Promise.reject(
          new Error('Microphone access requires HTTPS or localhost in this browser.')
        );
      }
      return navigator.mediaDevices.getUserMedia(constraints);
    });

  const RTCPC = PeerConnectionClass || globalThis.RTCPeerConnection;

  let containerEl = null;
  let joined = false;
  let muted = false;
  let pttEnabled = false;
  let pttHeld = false;
  let audioPlaybackBlocked = false;

  let localStream = null;
  let audioCtx = null;
  let meterTimer = null;

  /**
   * @type {Map<string, {
   *   pc: RTCPeerConnection,
   *   audioEl: HTMLAudioElement,
   *   pendingCandidates: Array<any>,
   *   signalQueue: Promise<void>,
   *   makingOffer: boolean,
   *   ignoreOffer: boolean,
   *   remoteDescriptionSet: boolean,
   *   iceRestartTimer: any,
   *   retryCount: number,
   *   status: 'connecting' | 'connected' | 'reconnecting' | 'failed',
   *   notifiedFailure: boolean,
   * }>}
   */
  const peersByPlayerId = new Map();
  /** @type {Map<string, { analyser: AnalyserNode, data: Uint8Array }>} */
  const analysersByPlayerId = new Map();
  let localAnalyser = null;

  /** @type {Array<{ playerId: string, name: string }>} */
  let roster = [];
  const speakingIds = new Set();

  function getPeerName(playerId) {
    return roster.find((p) => p.playerId === playerId)?.name || 'Player';
  }

  function hasFailedPeers() {
    for (const entry of peersByPlayerId.values()) {
      if (entry.status === 'failed') return true;
    }
    return false;
  }

  function applyTrackMuteState() {
    if (!localStream) return;
    const shouldTransmit = joined && (pttEnabled ? pttHeld : !muted);
    for (const track of localStream.getAudioTracks()) {
      track.enabled = shouldTransmit;
    }
  }

  function createAnalyserForStream(stream) {
    try {
      const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AudioContextClass) return null;
      if (!audioCtx) audioCtx = new AudioContextClass();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      return { analyser, data: new Uint8Array(analyser.frequencyBinCount) };
    } catch {
      return null;
    }
  }

  function measureRms(entry) {
    if (!entry) return 0;
    entry.analyser.getByteTimeDomainData(entry.data);
    let sum = 0;
    for (let i = 0; i < entry.data.length; i++) {
      const v = (entry.data[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / entry.data.length);
  }

  function startSpeakingMeter() {
    stopSpeakingMeter();
    meterTimer = setInterval(() => {
      const prev = Array.from(speakingIds).sort().join(',');
      speakingIds.clear();

      let localLevel = 0;
      if (joined && localAnalyser && (pttEnabled ? pttHeld : !muted)) {
        localLevel = measureRms(localAnalyser);
        if (localLevel > 0.035 && adapter.playerId) {
          speakingIds.add(adapter.playerId);
        }
      }

      for (const [pid, entry] of analysersByPlayerId.entries()) {
        if (measureRms(entry) > 0.035) {
          speakingIds.add(pid);
        }
      }

      const meterFill = containerEl?.querySelector('#voice-mic-meter-fill');
      if (meterFill) {
        meterFill.style.width = `${Math.min(100, Math.round(localLevel * 450))}%`;
      }

      const next = Array.from(speakingIds).sort().join(',');
      if (prev !== next) renderPeerBadges();
    }, 120);
  }

  function stopSpeakingMeter() {
    if (meterTimer) {
      clearInterval(meterTimer);
      meterTimer = null;
    }
    speakingIds.clear();
  }

  async function tryPlayAudio(audioEl) {
    if (!audioEl?.srcObject || typeof audioEl.play !== 'function') return true;
    try {
      await audioEl.play();
      return true;
    } catch (err) {
      if (err?.name === 'NotAllowedError') {
        audioPlaybackBlocked = true;
        renderBar();
      }
      return false;
    }
  }

  async function unlockBlockedAudio() {
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    let anyBlocked = false;
    for (const entry of peersByPlayerId.values()) {
      const ok = await tryPlayAudio(entry.audioEl);
      if (!ok) anyBlocked = true;
    }
    if (audioPlaybackBlocked !== anyBlocked) {
      audioPlaybackBlocked = anyBlocked;
      renderBar();
    }
  }

  function clearPeerTimers(entry) {
    if (entry?.iceRestartTimer) {
      clearTimeout(entry.iceRestartTimer);
      entry.iceRestartTimer = null;
    }
  }

  function cleanupPeer(remoteId) {
    const entry = peersByPlayerId.get(remoteId);
    if (!entry) return;
    clearPeerTimers(entry);
    entry.pendingCandidates.length = 0;
    entry.pc.onicecandidate = null;
    entry.pc.ontrack = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.oniceconnectionstatechange = null;
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    entry.audioEl.srcObject = null;
    entry.audioEl.remove();
    peersByPlayerId.delete(remoteId);
    analysersByPlayerId.delete(remoteId);
    speakingIds.delete(remoteId);
  }

  async function sendOfferToPeer(remoteId, { iceRestart = false } = {}) {
    const entry = peersByPlayerId.get(remoteId);
    if (!entry || !joined || !localStream) return;
    const { pc } = entry;
    entry.makingOffer = true;
    try {
      if (iceRestart && typeof pc.restartIce === 'function') {
        pc.restartIce();
      }
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (pc.signalingState === 'closed' || peersByPlayerId.get(remoteId) !== entry) return;
      await pc.setLocalDescription(offer);
      adapter.sendVoiceSignal?.(remoteId, {
        sdp: serializeDescription(pc.localDescription),
      });
    } catch {
      if (!iceRestart && peersByPlayerId.get(remoteId) === entry) {
        cleanupPeer(remoteId);
      }
    } finally {
      entry.makingOffer = false;
    }
  }

  function attemptIceRestart(remoteId) {
    const entry = peersByPlayerId.get(remoteId);
    if (!entry || !joined || !localStream) return;
    clearPeerTimers(entry);

    if (entry.retryCount >= MAX_ICE_RETRIES) {
      const wasFailed = entry.status === 'failed';
      entry.status = 'failed';
      if (!entry.notifiedFailure) {
        entry.notifiedFailure = true;
        onNotify?.(
          `Voice connection to ${getPeerName(remoteId)} failed. Strict mobile/NAT networks may require a TURN relay.`,
          true
        );
      }
      if (!wasFailed) renderBar();
      else renderPeerBadges();
      return;
    }

    entry.retryCount += 1;
    entry.status = 'reconnecting';
    renderPeerBadges();

    entry.signalQueue = entry.signalQueue.then(() =>
      sendOfferToPeer(remoteId, { iceRestart: true })
    );
  }

  function syncPeerConnectionHealth(remoteId) {
    const entry = peersByPlayerId.get(remoteId);
    if (!entry) return;
    const { pc } = entry;
    const connState = pc.connectionState;
    const iceState = pc.iceConnectionState;

    if (connState === 'closed') {
      cleanupPeer(remoteId);
      renderBar();
      return;
    }

    if (connState === 'connected' || iceState === 'connected' || iceState === 'completed') {
      clearPeerTimers(entry);
      const wasFailed = entry.status === 'failed';
      entry.retryCount = 0;
      entry.notifiedFailure = false;
      entry.status = 'connected';
      if (wasFailed) renderBar();
      else renderPeerBadges();
      return;
    }

    if (connState === 'failed' || iceState === 'failed') {
      attemptIceRestart(remoteId);
      return;
    }

    if (connState === 'disconnected' || iceState === 'disconnected') {
      entry.status = 'reconnecting';
      renderPeerBadges();
      if (!entry.iceRestartTimer) {
        entry.iceRestartTimer = setTimeout(() => {
          const current = peersByPlayerId.get(remoteId);
          if (!current) return;
          const c = current.pc.connectionState;
          const i = current.pc.iceConnectionState;
          if (c === 'disconnected' || c === 'failed' || i === 'disconnected' || i === 'failed') {
            attemptIceRestart(remoteId);
          }
        }, DISCONNECTED_RESTART_MS);
      }
    }
  }

  function createPeerEntry(remoteId) {
    if (peersByPlayerId.has(remoteId)) {
      return peersByPlayerId.get(remoteId);
    }
    if (!RTCPC) return null;

    const pc = new RTCPC({ iceServers: getIceServers(adapter) });
    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.muted = false;
    audioEl.volume = 1;
    // Avoid hidden=true (display:none), which can block audio playback on mobile WebKit
    audioEl.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;';
    document.body.appendChild(audioEl);

    const entry = {
      pc,
      audioEl,
      pendingCandidates: [],
      signalQueue: Promise.resolve(),
      makingOffer: false,
      ignoreOffer: false,
      remoteDescriptionSet: false,
      iceRestartTimer: null,
      retryCount: 0,
      status: 'connecting',
      notifiedFailure: false,
    };
    peersByPlayerId.set(remoteId, entry);

    if (localStream) {
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        adapter.sendVoiceSignal?.(remoteId, {
          candidate: serializeCandidate(event.candidate),
        });
      }
    };

    pc.ontrack = (event) => {
      const stream = event.streams?.[0] || new MediaStream([event.track]);
      if (audioEl.srcObject !== stream) {
        audioEl.srcObject = stream;
        const analyserEntry = createAnalyserForStream(stream);
        if (analyserEntry) analysersByPlayerId.set(remoteId, analyserEntry);
      }
      tryPlayAudio(audioEl);
    };

    pc.onconnectionstatechange = () => syncPeerConnectionHealth(remoteId);
    pc.oniceconnectionstatechange = () => syncPeerConnectionHealth(remoteId);

    return entry;
  }

  async function flushPendingCandidates(entry) {
    while (entry.pendingCandidates.length > 0) {
      const cand = entry.pendingCandidates.shift();
      try {
        await entry.pc.addIceCandidate(cand);
      } catch {
        // ignore stale/invalid candidate
      }
    }
  }

  async function syncMeshCalls() {
    if (!joined || !localStream || !adapter.playerId) return;
    const myId = adapter.playerId;
    const activeIds = new Set(roster.map((r) => r.playerId).filter((id) => id && id !== myId));

    let removedAny = false;
    for (const remoteId of Array.from(peersByPlayerId.keys())) {
      if (!activeIds.has(remoteId)) {
        cleanupPeer(remoteId);
        removedAny = true;
      }
    }
    if (removedAny) renderBar();

    for (const remoteId of activeIds) {
      if (!peersByPlayerId.has(remoteId) && myId < remoteId) {
        const entry = createPeerEntry(remoteId);
        if (!entry) continue;
        entry.signalQueue = entry.signalQueue.then(() => sendOfferToPeer(remoteId));
      }
    }
  }

  function handleVoiceSignal({ fromId, signal }) {
    if (!joined || !localStream || !fromId || !signal) return Promise.resolve();
    const entry = createPeerEntry(fromId);
    if (!entry) return Promise.resolve();

    entry.signalQueue = entry.signalQueue.then(async () => {
      if (!joined || !localStream || peersByPlayerId.get(fromId) !== entry) return;
      const { pc } = entry;
      try {
        if (signal.sdp) {
          const isOffer = signal.sdp.type === 'offer';
          const signalingState = pc.signalingState || 'stable';
          const offerCollision = isOffer && (entry.makingOffer || signalingState !== 'stable');
          const isPolite = Boolean(adapter.playerId && adapter.playerId > fromId);

          entry.ignoreOffer = !isPolite && offerCollision;
          if (entry.ignoreOffer) return;

          if (offerCollision && isPolite && signalingState !== 'stable') {
            try {
              await pc.setLocalDescription({ type: 'rollback' });
            } catch {
              // ignore if rollback is unsupported by mock/browser
            }
          }

          await pc.setRemoteDescription(signal.sdp);
          entry.remoteDescriptionSet = true;
          await flushPendingCandidates(entry);

          if (isOffer) {
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            adapter.sendVoiceSignal?.(fromId, {
              sdp: serializeDescription(pc.localDescription),
            });
          }
        } else if (signal.candidate) {
          if (entry.ignoreOffer) return;
          if (!entry.remoteDescriptionSet && !pc.remoteDescription) {
            entry.pendingCandidates.push(signal.candidate);
            return;
          }
          await pc.addIceCandidate(signal.candidate);
        }
      } catch {
        // ignore transient signaling race
      }
    });

    return entry.signalQueue;
  }

  function retryFailedPeers() {
    if (!joined || !localStream || !adapter.playerId) return;
    for (const [remoteId, entry] of Array.from(peersByPlayerId.entries())) {
      if (entry.status === 'failed') {
        cleanupPeer(remoteId);
      }
    }
    syncMeshCalls();
    renderBar();
  }

  function renderPeerBadges() {
    const listEl = containerEl?.querySelector('#voice-peers-list');
    if (!listEl) return;

    if (roster.length === 0) {
      listEl.innerHTML = '<span class="muted small">No one in voice yet</span>';
      return;
    }

    listEl.innerHTML = roster
      .map((p) => {
        const isSelf = p.playerId === adapter.playerId;
        const isSpeaking = speakingIds.has(p.playerId);
        const peerStatus = isSelf ? 'connected' : peersByPlayerId.get(p.playerId)?.status;
        const statusClass =
          peerStatus === 'failed'
            ? 'is-failed'
            : peerStatus === 'connecting' || peerStatus === 'reconnecting'
            ? 'is-connecting'
            : '';
        const title =
          peerStatus === 'failed'
            ? 'Audio failed (NAT/firewall may require TURN relay)'
            : peerStatus === 'reconnecting'
            ? 'Reconnecting audio...'
            : peerStatus === 'connecting'
            ? 'Connecting audio...'
            : 'Voice connected';
        return `
          <span class="voice-peer-pill ${isSpeaking ? 'is-speaking' : ''} ${statusClass}" title="${escapeHtml(
          title
        )}">
            <span class="voice-dot"></span>
            ${escapeHtml(p.name)}${peerStatus === 'failed' ? ' (No Audio)' : ''}
          </span>
        `;
      })
      .join('');
  }

  function renderBar() {
    if (!containerEl) return;
    const effectiveMuted = pttEnabled ? !pttHeld : muted;
    const showRetry = joined && hasFailedPeers();

    containerEl.innerHTML = `
      <div class="card voice-bar">
        <div class="voice-bar-left">
          <button type="button" class="btn btn-sm ${
            joined ? 'btn-danger-ghost' : 'btn-primary'
          }" id="btn-voice-toggle">
            ${joined ? 'Leave Voice' : 'Join Voice'}
          </button>

          ${
            joined
              ? `
                <button type="button" class="btn btn-sm ${
                  effectiveMuted ? 'btn-ghost' : 'btn-secondary'
                }" id="btn-voice-mute" ${pttEnabled ? 'disabled' : ''}>
                  ${effectiveMuted ? 'Mic Muted' : 'Mic Live'}
                </button>

                <label class="checkbox-row voice-ptt-toggle">
                  <input type="checkbox" id="chk-voice-ptt" ${pttEnabled ? 'checked' : ''} />
                  <span class="small">Push-to-Talk</span>
                </label>

                ${
                  pttEnabled
                    ? `<button type="button" class="btn btn-sm btn-secondary hold-ptt-btn ${
                        pttHeld ? 'is-talking' : ''
                      }" id="btn-hold-ptt">Hold Space / Hold to Talk</button>`
                    : ''
                }

                <div class="voice-meter" title="Microphone level">
                  <div id="voice-mic-meter-fill" class="voice-meter-fill"></div>
                </div>

                ${
                  audioPlaybackBlocked
                    ? `<button type="button" class="btn btn-sm btn-primary" id="btn-voice-unlock-audio">Enable Audio</button>`
                    : ''
                }

                ${
                  showRetry
                    ? `<button type="button" class="btn btn-sm btn-ghost" id="btn-voice-retry">Retry Audio</button>`
                    : ''
                }
              `
              : '<span class="muted small">Optional mic chat (or use room text chat)</span>'
          }
        </div>

        <div id="voice-peers-list" class="voice-peers-list"></div>
      </div>
    `;

    containerEl.querySelector('#btn-voice-toggle').addEventListener('click', () => {
      if (joined) leaveVoice();
      else joinVoice();
    });

    containerEl.querySelector('#btn-voice-mute')?.addEventListener('click', () => {
      muted = !muted;
      applyTrackMuteState();
      unlockBlockedAudio();
      renderBar();
    });

    containerEl.querySelector('#chk-voice-ptt')?.addEventListener('change', (e) => {
      pttEnabled = e.target.checked;
      pttHeld = false;
      applyTrackMuteState();
      unlockBlockedAudio();
      renderBar();
    });

    containerEl.querySelector('#btn-voice-unlock-audio')?.addEventListener('click', () => {
      unlockBlockedAudio();
    });

    containerEl.querySelector('#btn-voice-retry')?.addEventListener('click', () => {
      retryFailedPeers();
    });

    const pttBtn = containerEl.querySelector('#btn-hold-ptt');
    if (pttBtn) {
      const startTalk = (e) => {
        e.preventDefault();
        pttHeld = true;
        applyTrackMuteState();
        unlockBlockedAudio();
        pttBtn.classList.add('is-talking');
      };
      const stopTalk = () => {
        pttHeld = false;
        applyTrackMuteState();
        pttBtn.classList.remove('is-talking');
      };
      pttBtn.addEventListener('pointerdown', startTalk);
      pttBtn.addEventListener('pointerup', stopTalk);
      pttBtn.addEventListener('pointerleave', stopTalk);
      pttBtn.addEventListener('pointercancel', stopTalk);
    }

    renderPeerBadges();
  }

  async function joinVoice() {
    if (joined) return;
    try {
      localStream = await requestMic({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      joined = true;
      muted = false;
      pttHeld = false;
      audioPlaybackBlocked = false;
      applyTrackMuteState();

      localAnalyser = createAnalyserForStream(localStream);
      startSpeakingMeter();

      adapter.setVoiceJoined?.(true);
      roster = adapter.getVoicePeers?.() || roster;
      await syncMeshCalls();
      renderBar();
    } catch (err) {
      onNotify?.(
        err?.message || 'Microphone access denied. You can still play using text chat!',
        true
      );
    }
  }

  function leaveVoice({ notifyAdapter = true } = {}) {
    if (!joined && !localStream) return;
    joined = false;
    pttHeld = false;
    audioPlaybackBlocked = false;
    stopSpeakingMeter();

    for (const remoteId of Array.from(peersByPlayerId.keys())) {
      cleanupPeer(remoteId);
    }

    if (localStream) {
      for (const track of localStream.getTracks()) track.stop();
      localStream = null;
    }
    localAnalyser = null;

    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }

    if (notifyAdapter) {
      adapter.setVoiceJoined?.(false);
    }
    renderBar();
  }

  const onVoiceRoster = (nextRoster) => {
    roster = Array.isArray(nextRoster) ? nextRoster : [];
    syncMeshCalls();
    renderPeerBadges();
  };

  const onAdapterStatus = (info) => {
    if (info?.status === 'connected' && info.reconnected && joined) {
      adapter.setVoiceJoined?.(true);
    }
  };

  const onKeyDown = (e) => {
    if (!joined || !pttEnabled || e.code !== 'Space' || e.repeat) return;
    if (isTypingElement(document.activeElement)) return;
    e.preventDefault();
    pttHeld = true;
    applyTrackMuteState();
    containerEl?.querySelector('#btn-hold-ptt')?.classList.add('is-talking');
  };

  const onKeyUp = (e) => {
    if (!joined || !pttEnabled || e.code !== 'Space') return;
    if (isTypingElement(document.activeElement)) return;
    e.preventDefault();
    pttHeld = false;
    applyTrackMuteState();
    containerEl?.querySelector('#btn-hold-ptt')?.classList.remove('is-talking');
  };

  const unsubRoster = adapter.on?.('voice-roster', onVoiceRoster);
  const unsubSignal = adapter.on?.('voice-signal', handleVoiceSignal);
  const unsubStatus = adapter.on?.('status', onAdapterStatus);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  return {
    mount(container) {
      if (containerEl === container) return;
      containerEl = container;
      roster = adapter.getVoicePeers?.() || roster;
      renderBar();
    },
    joinVoice,
    leaveVoice,
    getState() {
      return {
        joined,
        muted,
        pttEnabled,
        pttHeld,
        audioPlaybackBlocked,
        activeCallCount: peersByPlayerId.size,
      };
    },
    destroy() {
      leaveVoice({ notifyAdapter: false });
      unsubRoster?.();
      unsubSignal?.();
      unsubStatus?.();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      if (containerEl) {
        containerEl.innerHTML = '';
        containerEl = null;
      }
    },
  };
}
