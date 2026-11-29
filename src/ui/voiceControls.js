/**
 * Native WebRTC voice controller for Spy Guy, signaled directly through the
 * Node.js WebSocket server (no external PeerJS broker needed).
 */

import { loadSavedVoiceTurnConfig } from './lobbyView.js';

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

function getIceServers() {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  const customTurn = loadSavedVoiceTurnConfig();
  if (customTurn) {
    iceServers.push({
      urls: customTurn.urls,
      ...(customTurn.username ? { username: customTurn.username } : {}),
      ...(customTurn.credential ? { credential: customTurn.credential } : {}),
    });
  }
  return iceServers;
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

  let localStream = null;
  let audioCtx = null;
  let meterTimer = null;

  /** @type {Map<string, { pc: RTCPeerConnection, audioEl: HTMLAudioElement }>} */
  const peersByPlayerId = new Map();
  /** @type {Map<string, { analyser: AnalyserNode, data: Uint8Array }>} */
  const analysersByPlayerId = new Map();
  let localAnalyser = null;

  /** @type {Array<{ playerId: string, name: string }>} */
  let roster = [];
  const speakingIds = new Set();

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

  function cleanupPeer(remoteId) {
    const entry = peersByPlayerId.get(remoteId);
    if (!entry) return;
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

  function createPeerConnection(remoteId) {
    if (peersByPlayerId.has(remoteId)) {
      return peersByPlayerId.get(remoteId).pc;
    }
    if (!RTCPC) return null;

    const pc = new RTCPC({ iceServers: getIceServers() });
    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.hidden = true;
    document.body.appendChild(audioEl);

    peersByPlayerId.set(remoteId, { pc, audioEl });

    if (localStream) {
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        adapter.sendVoiceSignal?.(remoteId, { candidate: event.candidate });
      }
    };

    pc.ontrack = (event) => {
      const stream = event.streams?.[0] || new MediaStream([event.track]);
      audioEl.srcObject = stream;
      audioEl.play?.().catch(() => {});
      const entry = createAnalyserForStream(stream);
      if (entry) analysersByPlayerId.set(remoteId, entry);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        cleanupPeer(remoteId);
        renderPeerBadges();
      }
    };

    return pc;
  }

  async function syncMeshCalls() {
    if (!joined || !localStream || !adapter.playerId) return;
    const myId = adapter.playerId;
    const activeIds = new Set(roster.map((r) => r.playerId).filter((id) => id && id !== myId));

    for (const remoteId of Array.from(peersByPlayerId.keys())) {
      if (!activeIds.has(remoteId)) cleanupPeer(remoteId);
    }

    for (const remoteId of activeIds) {
      if (!peersByPlayerId.has(remoteId) && myId < remoteId) {
        const pc = createPeerConnection(remoteId);
        if (!pc) continue;
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          adapter.sendVoiceSignal?.(remoteId, { sdp: pc.localDescription });
        } catch {
          cleanupPeer(remoteId);
        }
      }
    }
  }

  async function handleVoiceSignal({ fromId, signal }) {
    if (!joined || !localStream || !fromId || !signal) return;
    const pc = createPeerConnection(fromId);
    if (!pc) return;

    try {
      if (signal.sdp) {
        await pc.setRemoteDescription(signal.sdp);
        if (signal.sdp.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          adapter.sendVoiceSignal?.(fromId, { sdp: pc.localDescription });
        }
      } else if (signal.candidate) {
        await pc.addIceCandidate(signal.candidate);
      }
    } catch {
      // ignore transient signaling race
    }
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
        const isSpeaking = speakingIds.has(p.playerId);
        return `
          <span class="voice-peer-pill ${isSpeaking ? 'is-speaking' : ''}">
            <span class="voice-dot"></span>
            ${escapeHtml(p.name)}
          </span>
        `;
      })
      .join('');
  }

  function renderBar() {
    if (!containerEl) return;
    const effectiveMuted = pttEnabled ? !pttHeld : muted;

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
      renderBar();
    });

    containerEl.querySelector('#chk-voice-ptt')?.addEventListener('change', (e) => {
      pttEnabled = e.target.checked;
      pttHeld = false;
      applyTrackMuteState();
      renderBar();
    });

    const pttBtn = containerEl.querySelector('#btn-hold-ptt');
    if (pttBtn) {
      const startTalk = (e) => {
        e.preventDefault();
        pttHeld = true;
        applyTrackMuteState();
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
      localStream = await requestMic({ audio: true });
      joined = true;
      muted = false;
      pttHeld = false;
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
      return { joined, muted, pttEnabled, pttHeld, activeCallCount: peersByPlayerId.size };
    },
    destroy() {
      leaveVoice({ notifyAdapter: false });
      unsubRoster?.();
      unsubSignal?.();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      if (containerEl) {
        containerEl.innerHTML = '';
        containerEl = null;
      }
    },
  };
}
