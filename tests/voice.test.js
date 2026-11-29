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
  }
  setVoiceJoined(joined) {
    this.roster = joined ? [{ playerId: this.playerId, name: 'Alex' }] : [];
    this.emit('voice-roster', this.roster);
  }
  sendVoiceSignal(targetId, signal) {
    this.signalsSent.push({ targetId, signal });
  }
  getVoicePeers() {
    return this.roster;
  }
}

class FakeRTCPeerConnection {
  constructor() {
    this.localDescription = null;
    this.connectionState = 'new';
  }
  addTrack() {}
  async createOffer() {
    return { type: 'offer', sdp: 'fake-offer' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'fake-answer' };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription() {}
  async addIceCandidate() {}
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

  return results;
}
