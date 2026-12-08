/**
 * Native WebRTC voiceControls tests for Spy Guy (using mocked RTCPeerConnection + MediaStream).
 */

import { NetworkAdapter } from '../src/network/adapter.js';
import { createVoiceController } from '../src/ui/voiceControls.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

function createFakeStream() {
  const track = { enabled: true, stopped: false, stop() { this.stopped = true; } };
  return {
    track,
    getAudioTracks() { return [track]; },
    getTracks() { return [track]; },
  };
}

class FakeAdapter extends NetworkAdapter {
  constructor(playerId) {
    super();
    this.playerId = playerId;
    this.roster = [];
    this.signalsSent = [];
    this.voiceJoinedCalls = [];
    this.iceServers = [];
  }
  setVoiceJoined(joined) {
    this.voiceJoinedCalls.push(Boolean(joined));
    this.roster = joined ? [{ playerId: this.playerId, name: 'Alex' }] : [];
    this.emit('voice-roster', this.roster);
  }
  sendVoiceSignal(targetId, signal) {
    this.signalsSent.push({ targetId, signal });
  }
  getVoicePeers() {
    return this.roster;
  }
  getIceServers() {
    return this.iceServers;
  }
}

class FakeRTCPeerConnection {
  static instances = [];
  constructor(config) {
    this.config = config;
    this.localDescription = null;
    this.remoteDescription = null;
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.addedCandidates = [];
    this.offerCalls = [];
    this.restartIceCalled = 0;
    FakeRTCPeerConnection.instances.push(this);
  }
  addTrack() {}
  restartIce() {
    this.restartIceCalled += 1;
  }
  async createOffer(opts) {
    this.offerCalls.push(opts || {});
    return { type: 'offer', sdp: opts?.iceRestart ? 'fake-restart-offer' : 'fake-offer' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'fake-answer' };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
  }
  async addIceCandidate(cand) {
    if (!this.remoteDescription) {
      throw new Error('InvalidStateError: remoteDescription is null');
    }
    this.addedCandidates.push(cand);
  }
  close() {
    this.connectionState = 'closed';
  }
}

export async function runAllVoiceTests() {
  const results = [];
  async function runTest(name, fn) {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (err) {
      results.push({ name, passed: false, error: err.message });
    }
  }

  await runTest('VoiceControls: Join, Mute, Push-to-Talk, Leave, and WebSocket offer signaling', async () => {
    FakeRTCPeerConnection.instances = [];
    const adapter = new FakeAdapter('p-a');
    const fakeStream = createFakeStream();
    const slot = document.getElementById('sandbox-voice');

    const vc = createVoiceController({
      adapter,
      getUserMedia: async () => fakeStream,
      PeerConnectionClass: FakeRTCPeerConnection,
    });
    vc.mount(slot);
    await vc.joinVoice();
    assert(vc.getState().joined === true);
    assert(fakeStream.track.enabled === true);

    // Mute
    slot.querySelector('#btn-voice-mute').click();
    assert(vc.getState().muted === true && fakeStream.track.enabled === false);

    // Push-to-Talk
    const ptt = slot.querySelector('#chk-voice-ptt');
    ptt.checked = true;
    ptt.dispatchEvent(new Event('change'));
    const hold = slot.querySelector('#btn-hold-ptt');
    hold.dispatchEvent(new PointerEvent('pointerdown'));
    assert(fakeStream.track.enabled === true);
    hold.dispatchEvent(new PointerEvent('pointerup'));
    assert(fakeStream.track.enabled === false);

    // Remote peer p-z joins (p-a < p-z -> p-a sends WebRTC offer via WebSocket)
    adapter.emit('voice-roster', [
      { playerId: 'p-a', name: 'Alex' },
      { playerId: 'p-z', name: 'Zed' },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert(
      adapter.signalsSent.some((s) => s.targetId === 'p-z' && s.signal.sdp?.type === 'offer'),
      'Should send WebRTC offer over WebSocket adapter'
    );

    vc.leaveVoice();
    assert(fakeStream.track.stopped === true);
    vc.destroy();
  });

  await runTest('VoiceControls: Buffers early ICE candidates until remoteDescription is set', async () => {
    FakeRTCPeerConnection.instances = [];
    const adapter = new FakeAdapter('p-z');
    const fakeStream = createFakeStream();
    const slot = document.getElementById('sandbox-voice');

    const vc = createVoiceController({
      adapter,
      getUserMedia: async () => fakeStream,
      PeerConnectionClass: FakeRTCPeerConnection,
    });
    vc.mount(slot);
    await vc.joinVoice();

    // Candidate arrives before offer from p-a
    await adapter.emit('voice-signal', {
      fromId: 'p-a',
      signal: { candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ srflx' } },
    });
    await new Promise((r) => setTimeout(r, 15));

    const pc = FakeRTCPeerConnection.instances[0];
    assert(pc, 'PeerConnection should be created');
    assert(pc.addedCandidates.length === 0, 'Candidate must wait for remoteDescription');

    // Offer arrives -> sets remoteDescription, sends answer, and flushes candidate
    await adapter.emit('voice-signal', {
      fromId: 'p-a',
      signal: { sdp: { type: 'offer', sdp: 'remote-offer' } },
    });
    await new Promise((r) => setTimeout(r, 20));

    assert(pc.addedCandidates.length === 1, 'Buffered ICE candidate should be flushed after offer');
    assert(
      adapter.signalsSent.some((s) => s.targetId === 'p-a' && s.signal.sdp?.type === 'answer'),
      'Should send answer after offer'
    );

    vc.destroy();
  });

  await runTest('VoiceControls: Re-syncs VOICE_STATUS on WebSocket reconnect and recovers ICE failures', async () => {
    FakeRTCPeerConnection.instances = [];
    const notifications = [];
    const adapter = new FakeAdapter('p-a');
    adapter.iceServers = [{ urls: 'turn:relay.example.com:443', username: 'u', credential: 'p' }];
    const fakeStream = createFakeStream();
    const slot = document.getElementById('sandbox-voice');

    const vc = createVoiceController({
      adapter,
      onNotify: (msg, isErr) => notifications.push({ msg, isErr }),
      getUserMedia: async () => fakeStream,
      PeerConnectionClass: FakeRTCPeerConnection,
    });
    vc.mount(slot);
    await vc.joinVoice();
    assert(adapter.voiceJoinedCalls.length === 1);

    // Simulate WebSocket reconnect
    adapter.emit('status', { status: 'connected', reconnected: true });
    assert(adapter.voiceJoinedCalls.length === 2, 'Should re-send VOICE_STATUS after WS reconnect');

    // Remote peer joins and receives server-configured TURN ICE server
    adapter.emit('voice-roster', [
      { playerId: 'p-a', name: 'Alex' },
      { playerId: 'p-z', name: 'Zed' },
    ]);
    await new Promise((r) => setTimeout(r, 20));

    const pc = FakeRTCPeerConnection.instances[0];
    assert(
      pc.config.iceServers.some((s) => s.urls === 'turn:relay.example.com:443'),
      'PeerConnection should include server TURN config'
    );

    // Simulate ICE failure -> triggers restart twice, then marks failed and shows Retry Audio
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange();
    await new Promise((r) => setTimeout(r, 15));
    assert(pc.restartIceCalled === 1, 'First failure should trigger ICE restart');

    pc.oniceconnectionstatechange();
    await new Promise((r) => setTimeout(r, 15));
    assert(pc.restartIceCalled === 2, 'Second failure should trigger ICE restart');

    pc.oniceconnectionstatechange();
    await new Promise((r) => setTimeout(r, 15));
    assert(slot.querySelector('#btn-voice-retry') !== null, 'Should show Retry Audio button on failure');
    assert(notifications.some((n) => n.isErr && n.msg.includes('TURN')), 'Should notify user about NAT/TURN');

    vc.destroy();
  });

  await runTest('VoiceControls: Surfaces Enable Audio button if browser blocks remote autoplay', async () => {
    FakeRTCPeerConnection.instances = [];
    const adapter = new FakeAdapter('p-a');
    const fakeStream = createFakeStream();
    const slot = document.getElementById('sandbox-voice');

    const vc = createVoiceController({
      adapter,
      getUserMedia: async () => fakeStream,
      PeerConnectionClass: FakeRTCPeerConnection,
    });
    vc.mount(slot);
    await vc.joinVoice();

    adapter.emit('voice-roster', [
      { playerId: 'p-a', name: 'Alex' },
      { playerId: 'p-z', name: 'Zed' },
    ]);
    await new Promise((r) => setTimeout(r, 20));

    const pc = FakeRTCPeerConnection.instances[0];
    const audioEl = document.body.querySelector('audio:last-of-type');
    let shouldBlock = true;
    audioEl.play = async () => {
      if (shouldBlock) {
        const err = new Error('Autoplay blocked');
        err.name = 'NotAllowedError';
        throw err;
      }
    };

    const remoteStream =
      typeof MediaStream === 'function' ? new MediaStream() : createFakeStream();
    pc.ontrack({ streams: [remoteStream] });
    await new Promise((r) => setTimeout(r, 20));
    assert(vc.getState().audioPlaybackBlocked === true, 'Should mark audioPlaybackBlocked when play rejects');
    const unlockBtn = slot.querySelector('#btn-voice-unlock-audio');
    assert(unlockBtn !== null, 'Should render Enable Audio button');

    shouldBlock = false;
    unlockBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert(vc.getState().audioPlaybackBlocked === false, 'Clicking Enable Audio should unlock playback');
    assert(slot.querySelector('#btn-voice-unlock-audio') === null, 'Unlock button should disappear once unblocked');

    vc.destroy();
  });

  return results;
}
