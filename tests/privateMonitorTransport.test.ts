import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrivateMonitorTransport, type PrivateMonitorSignal } from '../src/core/audio/monitor/privateMonitorTransport';
const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
class FakeStream {
 constructor(public tracks: any[] = [], public id = 'stream') {}
 getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
}
class FakePeer {
 static peers: FakePeer[] = [];
 static delayedOffer: Promise<RTCSessionDescriptionInit> | undefined;
 localDescription: RTCSessionDescriptionInit | null = null;
 remoteDescription: RTCSessionDescriptionInit | null = null;
 connectionState = 'new'; closed = false;
 onicecandidate: ((event: any) => void) | null = null;
 ontrack: ((event: any) => void) | null = null;
 onconnectionstatechange: (() => void) | null = null;
 transceivers: { direction: string; track?: any; sender: any }[] = [];
 private sender(track: any = null) { const x = { track, replaceTrack: async (t: any) => { x.track = t; } }; return x; }
 candidates: any[] = [];
 calls: string[] = [];
 constructor(public config: any = {}) { FakePeer.peers.push(this); }
 addTransceiver(track: any, options: any) { this.transceivers.push({ track, direction: options.direction, sender: this.sender(track) }); }
 getTransceivers() { return this.transceivers; }
 async createOffer() { return FakePeer.delayedOffer ?? { type: 'offer' as const, sdp }; }
 async createAnswer() { return { type: 'answer' as const, sdp }; }
 async setLocalDescription(value: RTCSessionDescriptionInit) { this.localDescription = value; this.calls.push('local'); }
 async setRemoteDescription(value: RTCSessionDescriptionInit) { this.remoteDescription = value; this.calls.push('remote'); if (!this.transceivers.length) this.transceivers.push({ direction: 'sendrecv', sender: this.sender() }); }
 async addIceCandidate(candidate: any) { this.candidates.push(candidate); this.calls.push('candidate'); }
 close() { this.closed = true; }
}
const tick = () => new Promise(r => setTimeout(r, 0));
function fixture() {
 let receive: (signal: PrivateMonitorSignal) => void = () => {};
 const send = vi.fn(), audio = vi.fn(), error = vi.fn(), plugins = vi.fn(), connected = vi.fn(), unsubscribe = vi.fn();
 const transport = new PrivateMonitorTransport({ sendSignal: send, subscribeSignals: cb => { receive = cb; return unsubscribe; },
  getRtcConfiguration: () => ({ iceServers: [{ urls: 'turn:relay' }] }), onAudioStream: audio, onPluginStream: plugins, onError: error, onConnected: connected });
 return { transport, send, audio, plugins, error, connected, unsubscribe, signal: (signal: PrivateMonitorSignal) => receive(signal) };
}
beforeEach(() => { FakePeer.peers = []; FakePeer.delayedOffer = undefined; vi.stubGlobal('RTCPeerConnection', FakePeer); vi.stubGlobal('MediaStream', FakeStream); });
afterEach(() => vi.unstubAllGlobals());
const track = (id: string, stop = vi.fn()) => ({ kind: 'audio', id, stop });
const stream = (...tracks: any[]) => new FakeStream(tracks) as unknown as MediaStream;
it('owner sends each member its own mix and takes back only their plugins; no self/video, no track stop', async () => {
 const f = fixture(), stop = vi.fn(), ids = ['a', 'b', 'c'];
 const streams = new Map(ids.map(id => [id, stream(track(`for-${id}`, stop), { kind: 'video', id: 'video', stop })]));
 const state = { userId: 'owner', ownerId: 'owner', memberIds: ['owner', ...ids], streams };
 f.transport.update(state); await tick();
 expect(FakePeer.peers).toHaveLength(3);
 expect(FakePeer.peers.map(pc => pc.transceivers.map(t => [t.direction, t.track.id]))).toEqual(ids.map(id => [['sendrecv', `for-${id}`]]));
 expect(f.send.mock.calls.map(call => call[0].targetUserId).sort()).toEqual(ids);
 f.transport.update({ ...state, memberIds: [...state.memberIds].reverse() }); expect(FakePeer.peers).toHaveLength(3);
 f.audio.mockClear(); FakePeer.peers[1].ontrack!({ track: track('own-b'), streams: [] });
 expect(f.audio).not.toHaveBeenCalled(); expect(f.plugins.mock.calls.map(c => [c[0], c[1].getAudioTracks()[0].id])).toEqual([['b', 'own-b']]);
 f.transport.dispose(); expect(f.plugins).toHaveBeenLastCalledWith('c', null);
 expect(FakePeer.peers.every(pc => pc.closed)).toBe(true); expect(stop).not.toHaveBeenCalled(); expect(f.unsubscribe).toHaveBeenCalledOnce();
});
it('member sends its own plugins back on the same connection, before or after the offer', async () => {
 const f = fixture(), own = track('own') as unknown as MediaStreamTrack; f.transport.setPluginTrack(own);
 f.transport.update({ userId: 'a', ownerId: 'owner', memberIds: ['owner', 'a'] });
 f.signal({ senderUserId: 'owner', targetUserId: 'a', type: 'offer', sdp }); await tick();
 const sender = FakePeer.peers[0].transceivers[0].sender; expect(sender.track).toBe(own);
 f.transport.setPluginTrack(null); await tick(); expect(sender.track).toBeNull();
 f.transport.setPluginTrack(own); await tick(); expect(sender.track).toBe(own);
 expect(FakePeer.peers).toHaveLength(1); f.transport.dispose();
});
it('member accepts only current-owner audio, queues early ICE and answers in both directions; foreign/video messages ignored', async () => {
 const f = fixture(); f.transport.update({ userId: 'a', ownerId: 'owner', memberIds: ['owner', 'a', 'b'] });
 f.signal({ senderUserId: 'b', targetUserId: 'a', type: 'offer', sdp });
 f.signal({ senderUserId: 'owner', targetUserId: 'a', type: 'offer', sdp: sdp + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' });
 expect(FakePeer.peers).toHaveLength(0);
 f.signal({ senderUserId: 'owner', targetUserId: 'a', type: 'candidate', link: 'neu', candidate: { candidate: 'early' } }); await tick();
 expect(FakePeer.peers).toHaveLength(0);
 f.signal({ senderUserId: 'owner', targetUserId: 'a', type: 'offer', link: 'neu', sdp }); await tick();
 const pc = FakePeer.peers[0];
 expect(pc.calls.indexOf('remote')).toBeLessThan(pc.calls.indexOf('candidate'));
 expect(pc.candidates).toEqual([{ candidate: 'early' }]); expect(pc.transceivers.every(t => t.direction === 'sendrecv')).toBe(true);
 expect(f.send).toHaveBeenCalledWith({ targetUserId: 'owner', type: 'answer', link: 'neu', sdp });
 const audio = { kind: 'audio', id: 'track' }, video = { kind: 'video' };
 pc.ontrack!({ track: audio, streams: [new FakeStream([audio, video])] });
 expect(f.audio.mock.calls.at(-1)?.[0].getAudioTracks()).toEqual([audio]);
 const staleTrack = pc.ontrack!; f.transport.update({ userId: 'a', ownerId: 'b', memberIds: ['owner', 'a', 'b'] });
 expect(pc.closed).toBe(true); f.audio.mockClear(); staleTrack({ track: audio, streams: [] }); expect(f.audio).not.toHaveBeenCalled(); f.transport.dispose();
});
it('owner change while offer is pending prevents stale description or signaling; dispose is idempotent', async () => {
 let resolveOffer!: (value: RTCSessionDescriptionInit) => void;
 FakePeer.delayedOffer = new Promise(r => { resolveOffer = r; });
 const f = fixture(), stop = vi.fn(); f.transport.update({ userId: 'owner', ownerId: 'owner', memberIds: ['owner', 'a'], streams: new Map([['a', new FakeStream([{ kind: 'audio', id: 'audio', stop }]) as unknown as MediaStream]]) });
 const old = FakePeer.peers[0]; f.transport.update({ userId: 'owner', ownerId: 'a', memberIds: ['owner', 'a'] });
 resolveOffer({ type: 'offer', sdp }); await tick();
 expect(old.closed).toBe(true); expect(old.localDescription).toBeNull(); expect(f.send.mock.calls).toEqual([[{ targetUserId: 'a', type: 'ready' }]]);
 f.transport.dispose(); f.transport.dispose(); expect(f.unsubscribe).toHaveBeenCalledOnce(); expect(stop).not.toHaveBeenCalled();
});

it('Halter handelt eine nicht zustande gekommene Verbindung neu aus, ab dem zweiten Mal nur über das Relay', async () => {
 vi.useFakeTimers();
 try {
  const f = fixture(); f.transport.update({ userId: 'owner', ownerId: 'owner', memberIds: ['owner', 'a'], streams: new Map([['a', new FakeStream([{ kind: 'audio', id: 'x' }]) as unknown as MediaStream]]) });
  const policies = () => FakePeer.peers.map(pc => pc.config.iceTransportPolicy ?? 'all');
  await vi.advanceTimersByTimeAsync(8100); expect(policies()).toEqual(['all', 'all']); expect(FakePeer.peers[0].closed).toBe(true);
  await vi.advanceTimersByTimeAsync(8100); expect(policies()).toEqual(['all', 'all', 'relay']);
  // Gibt nie auf: auch nach Minuten kommt der Ton noch, sobald das Netz es zulässt.
  await vi.advanceTimersByTimeAsync(180_000); const tries = FakePeer.peers.length; expect(tries).toBeGreaterThan(9); expect(tries).toBeLessThan(14);
  const pc = FakePeer.peers.at(-1)!; pc.connectionState = 'connected'; pc.onconnectionstatechange!(); await vi.advanceTimersByTimeAsync(60000);
  expect(FakePeer.peers).toHaveLength(tries); f.transport.dispose();
 } finally { vi.useRealTimers(); }
});
it('Mithörer meldet Empfang erst bei stehender Verbindung', async () => {
 const f = fixture(); f.transport.update({ userId: 'a', ownerId: 'owner', memberIds: ['owner', 'a'] });
 f.signal({ senderUserId: 'owner', targetUserId: 'a', type: 'offer', sdp }); await tick();
 const pc = FakePeer.peers[0]; expect(f.connected).not.toHaveBeenCalled();
 pc.connectionState = 'connected'; pc.onconnectionstatechange!(); expect(f.connected).toHaveBeenLastCalledWith(true);
 pc.connectionState = 'failed'; pc.onconnectionstatechange!(); expect(f.connected).toHaveBeenLastCalledWith(false); f.transport.dispose();
});
it('kommt oder geht jemand, läuft der Ton der anderen auf derselben Verbindung weiter', async () => {
 const f = fixture(), streams = new Map([['a', stream(track('for-a'))]]), owner = { userId: 'owner', ownerId: 'owner' };
 f.transport.update({ ...owner, memberIds: ['owner', 'a'], streams }); await tick();
 streams.set('b', stream(track('for-b'))); f.transport.update({ ...owner, memberIds: ['owner', 'a', 'b'], streams: new Map(streams) }); await tick();
 expect(FakePeer.peers.map(pc => pc.closed)).toEqual([false, false]);
 f.transport.update({ ...owner, memberIds: ['owner', 'a'], streams: new Map(streams) }); expect(FakePeer.peers.map(pc => pc.closed)).toEqual([false, true]);
 const g = fixture(); g.transport.update({ userId: 'a', ownerId: 'owner', memberIds: ['owner', 'a'] });
 g.signal({ senderUserId: 'owner', targetUserId: 'a', type: 'offer', link: '1', sdp }); await tick(); g.audio.mockClear();
 g.transport.update({ userId: 'a', ownerId: 'owner', memberIds: ['owner', 'a', 'b'] });
 expect(FakePeer.peers[2].closed).toBe(false); expect(g.audio).not.toHaveBeenCalled(); f.transport.dispose(); g.transport.dispose();
});
it('Mitglied meldet sich bereit, der DJ baut sofort neu auf; Post eines früheren Aufbaus zählt nicht', async () => {
 const f = fixture(), g = fixture();
 g.transport.update({ userId: 'a', ownerId: 'owner', memberIds: ['owner', 'a'] }); expect(g.send.mock.calls).toEqual([[{ targetUserId: 'owner', type: 'ready' }]]);
 f.transport.update({ userId: 'owner', ownerId: 'owner', memberIds: ['owner', 'a'], streams: new Map([['a', stream(track('x'))]]) }); await tick();
 f.signal({ senderUserId: 'a', targetUserId: 'owner', type: 'ready' }); await tick();
 expect(FakePeer.peers.map(pc => pc.closed)).toEqual([true, false]);
 const [old, now] = f.send.mock.calls.map(c => c[0].link); expect(old).not.toBe(now);
 f.signal({ senderUserId: 'a', targetUserId: 'owner', type: 'answer', link: old, sdp }); await tick(); expect(FakePeer.peers[1].remoteDescription).toBeNull();
 f.signal({ senderUserId: 'a', targetUserId: 'owner', type: 'answer', link: now, sdp }); await tick(); expect(FakePeer.peers[1].remoteDescription).toMatchObject({ type: 'answer' });
 f.transport.dispose(); g.transport.dispose();
});
