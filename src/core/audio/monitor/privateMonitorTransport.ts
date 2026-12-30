import type { WebRtcPlayoutSample } from '../live/followClickAlign';
import { withMusicOpus } from '../../transport/opusMusicSdp';
/**
 * Private headphone audio between the DJ (mixerMONK holder) and each member. Never adds tracks to
 * Main-Out peers. DJ → member: Main without the member's own plugins. Member → DJ: only the
 * member's own plugins that the DJ has taken into Main.
 */
export interface PrivateMonitorSignal {
  /** `ready`: Mitglied ist (wieder) empfangsbereit, der DJ baut seine Verbindung sofort auf. */
  senderUserId: string; targetUserId: string; type: 'offer' | 'answer' | 'candidate' | 'ready';
  /** Kennung des Verbindungsaufbaus: Nachrichten eines früheren Aufbaus zählen nicht mehr. */
  link?: string;
  sdp?: string; candidate?: RTCIceCandidateInit | null;
}
export interface PrivateMonitorState {
  userId: string; ownerId: string; memberIds: readonly string[];
  /** DJ: Main-Ton je Mitglied. */
  streams?: ReadonlyMap<string, MediaStream>;
}
export interface PrivateMonitorDeps {
  sendSignal(signal: Omit<PrivateMonitorSignal, 'senderUserId'>): void;
  subscribeSignals(listener: (signal: PrivateMonitorSignal) => void): () => void;
  getRtcConfiguration(): RTCConfiguration;
  onAudioStream(stream: MediaStream | null): void;
  /** DJ: Ton der eigenen Plugins eines Mitglieds (oder sein Ende). */
  onPluginStream?(userId: string, stream: MediaStream | null): void;
  onError?(error: Error): void;
  /** Mithörer: steht die Verbindung zum Halter wirklich? Ein Track allein beweist noch keinen Ton. */
  onConnected?(connected: boolean): void;
}
/** So lange darf der Aufbau dauern, bevor der Halter die Verbindung neu aushandelt. */
const CONNECT_TIMEOUT_MS = 8000;
/** Nach so vielen Fehlversuchen seltener probieren – aber nie aufgeben, sonst bliebe das Mitglied stumm. */
const FAST_RESTARTS = 5;
const SLOW_RETRY_MS = 30_000;
interface Peer {
  pc: RTCPeerConnection; link: string; stream?: MediaStream; pending: (RTCIceCandidateInit | null)[]; incoming: Promise<void>;
  restarts: number; timer: ReturnType<typeof setTimeout> | null;
}
const trackIds = (stream: MediaStream | undefined) => (stream?.getAudioTracks() ?? []).map(t => t.id).join(' ');
const audioSdp = (sdp: string | undefined) => {
  if (typeof sdp !== 'string') return false;
  const media = sdp.split(/\r?\n/).filter(line => line.startsWith('m='));
  return sdp.startsWith('v=0') && media.length > 0 && media.every(line => /^m=audio\s/.test(line));
};
export class PrivateMonitorTransport {
  private state: PrivateMonitorState = { userId: '', ownerId: '', memberIds: [] };
  private key = '';
  private epoch = 0;
  private disposed = false;
  private peers = new Map<string, Peer>();
  private early: { link: string; candidates: (RTCIceCandidateInit | null)[] } = { link: '', candidates: [] };
  private unsubscribe: () => void;
  /** Mitglied: eigener Plugin-Ton für den DJ. */
  private pluginTrack: MediaStreamTrack | null = null;
  constructor(private readonly deps: PrivateMonitorDeps) {
    this.unsubscribe = deps.subscribeSignals(signal => this.receive(signal));
  }
  update(state: PrivateMonitorState): void {
    if (this.disposed) return;
    const memberIds = [...new Set(state.memberIds.filter(Boolean))].sort();
    const dj = state.userId === state.ownerId;
    const valid = Boolean(state.userId && state.ownerId) && memberIds.includes(state.userId) && memberIds.includes(state.ownerId);
    const key = JSON.stringify([state.userId, state.ownerId, valid]);
    const changed = key !== this.key;
    // Nur die eigene Rolle baut alles neu auf. Kommt oder geht jemand anderes, läuft der Ton der übrigen weiter.
    if (changed) { this.reset(); this.key = key; }
    this.state = { ...state, memberIds, streams: dj ? state.streams : undefined };
    if (!valid) return;
    if (!dj) { if (changed) this.deps.sendSignal({ targetUserId: state.ownerId, type: 'ready' }); return; }
    for (const [id, peer] of [...this.peers]) if (!memberIds.includes(id) || trackIds(peer.stream) !== trackIds(this.state.streams?.get(id))) this.close(id);
    for (const id of memberIds) if (id !== state.userId && !this.peers.has(id)) this.connect(id);
  }
  /** DJ: Verbindung zu einem Mitglied (neu) aufbauen. */
  private connect(id: string, restarts = 0): void {
    const stream = this.state.streams?.get(id);
    this.close(id);
    if (!stream?.getAudioTracks().length) return;
    const config = this.deps.getRtcConfiguration();
    const relay = restarts > 1 && (config.iceServers ?? []).some(s => [s.urls].flat().some(u => /^turns?:/.test(u)));
    const peer = this.create(id, crypto.randomUUID(), relay ? { ...config, iceTransportPolicy: 'relay' } : config);
    peer.stream = stream; peer.restarts = restarts;
    // Borrow tracks from the existing master destination. Never stop them.
    for (const track of stream.getAudioTracks()) peer.pc.addTransceiver(track, { direction: 'sendrecv', streams: [stream] });
    void this.offer(id, peer, this.epoch);
  }
  /** Mitglied: Ton der eigenen Plugins setzen oder wegnehmen; keine neue Aushandlung nötig. */
  setPluginTrack(track: MediaStreamTrack | null): void {
    if (this.disposed || this.pluginTrack === track) return;
    this.pluginTrack = track;
    const peer = this.state.userId !== this.state.ownerId ? this.peers.get(this.state.ownerId) : undefined;
    if (peer) void this.sendPlugins(peer).catch(error => this.error(error));
  }
  private async sendPlugins(peer: Peer): Promise<void> {
    await Promise.all(peer.pc.getTransceivers().map(t => (t.sender.track === this.pluginTrack ? undefined : t.sender.replaceTrack(this.pluginTrack))));
  }
  /** TODO I1: Empfangszähler des Main-Monitor-Tracks vom Halter (getStats). */
  async receiverPlayoutStats(): Promise<WebRtcPlayoutSample | null> {
    if (this.disposed || this.state.userId === this.state.ownerId) return null;
    const peer = this.peers.get(this.state.ownerId);
    if (!peer) return null;
    const report = await peer.pc.getStats();
    let inbound: WebRtcPlayoutSample | null = null, rtt: number | null = null;
    report.forEach((s: Record<string, unknown>) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio' && typeof s.jitterBufferDelay === 'number' && typeof s.jitterBufferEmittedCount === 'number') {
        inbound = { jitterBufferDelay: s.jitterBufferDelay, jitterBufferEmittedCount: s.jitterBufferEmittedCount, roundTripTimeS: null };
      } else if (s.type === 'candidate-pair' && s.nominated === true && typeof s.currentRoundTripTime === 'number') rtt = s.currentRoundTripTime;
    });
    return inbound ? { ...(inbound as WebRtcPlayoutSample), roundTripTimeS: rtt } : null;
  }
  private active(id: string, peer: Peer, epoch: number): boolean {
    return !this.disposed && this.epoch === epoch && this.peers.get(id) === peer;
  }
  private create(id: string, link: string, config: RTCConfiguration): Peer {
    const pc = new RTCPeerConnection(config), epoch = this.epoch;
    const peer: Peer = { pc, link, pending: [], incoming: Promise.resolve(), restarts: 0, timer: null }; this.peers.set(id, peer);
    pc.onicecandidate = event => {
      if (!this.active(id, peer, epoch)) return;
      this.deps.sendSignal({ targetUserId: id, type: 'candidate', link, candidate: event.candidate?.toJSON() ?? null });
    };
    pc.ontrack = event => {
      if (!this.active(id, peer, epoch) || event.track.kind !== 'audio') return;
      if (this.state.userId === this.state.ownerId) { this.deps.onPluginStream?.(id, new MediaStream([event.track])); return; }
      if (id !== this.state.ownerId) return;
      const tracks = event.streams[0]?.getAudioTracks() ?? [event.track];
      this.deps.onAudioStream(new MediaStream(tracks));
    };
    pc.onconnectionstatechange = () => {
      if (!this.active(id, peer, epoch)) return;
      const owner = this.state.userId === this.state.ownerId;
      if (!owner && id === this.state.ownerId) this.deps.onConnected?.(pc.connectionState === 'connected');
      if (pc.connectionState === 'connected') {
        peer.restarts = 0;
        if (peer.timer) { clearTimeout(peer.timer); peer.timer = null; }
        return;
      }
      if (owner && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) this.watch(id, peer, epoch, pc.connectionState === 'failed' ? 0 : CONNECT_TIMEOUT_MS);
      if (pc.connectionState === 'failed') this.deps.onError?.(new Error('Private monitor audio connection failed'));
    };
    return peer;
  }
  /** Halter: kommt die Verbindung nicht zustande, neu aufbauen – ab dem zweiten Mal nur über das Relay (Mobilfunk/strenge Router). */
  private watch(id: string, peer: Peer, epoch: number, delayMs = CONNECT_TIMEOUT_MS) {
    if (peer.timer) clearTimeout(peer.timer);
    peer.timer = setTimeout(() => {
      peer.timer = null;
      if (this.active(id, peer, epoch) && peer.pc.connectionState !== 'connected') this.connect(id, peer.restarts + 1);
    }, peer.restarts >= FAST_RESTARTS ? SLOW_RETRY_MS : delayMs);
  }
  private async offer(id: string, peer: Peer, epoch: number) {
    this.watch(id, peer, epoch);
    try {
      // Musik statt Sprache: Stereo und volle Bitrate, sonst klingt der Kopfhörer wie ein Telefon.
      const offer = withMusicOpus(await peer.pc.createOffer());
      if (!this.active(id, peer, epoch)) return;
      await peer.pc.setLocalDescription(offer);
      if (!this.active(id, peer, epoch)) return;
      this.deps.sendSignal({ targetUserId: id, type: 'offer', link: peer.link, sdp: peer.pc.localDescription?.sdp ?? offer.sdp });
    } catch (error) { if (this.active(id, peer, epoch)) this.error(error); }
  }
  private receive(signal: PrivateMonitorSignal) {
    if (this.disposed || !signal || signal.targetUserId !== this.state.userId || !this.state.memberIds.includes(signal.senderUserId)) return;
    const owner = this.state.userId === this.state.ownerId;
    if (owner ? signal.type === 'offer' || signal.senderUserId === this.state.userId : signal.senderUserId !== this.state.ownerId || signal.type === 'answer' || signal.type === 'ready') return;
    if (signal.type === 'ready') { this.connect(signal.senderUserId); return; }
    if (!['offer', 'answer', 'candidate'].includes(signal.type)) return;
    if (signal.type !== 'candidate' && !audioSdp(signal.sdp)) return;
    const epoch = this.epoch, id = signal.senderUserId;
    let peer = this.peers.get(id);
    if (!peer || peer.link !== (signal.link ?? '')) {
      // Der DJ nimmt nur Antworten auf seinen laufenden Aufbau an, das Mitglied beginnt nur mit einem Angebot.
      const link = signal.link ?? '';
      if (owner || signal.type === 'answer') return;
      if (signal.type === 'candidate') { // kann seinem Angebot knapp vorauslaufen
        if (this.early.link !== link) this.early = { link, candidates: [] };
        this.early.candidates.push(signal.candidate ?? null);
        return;
      }
      this.close(id);
      peer = this.create(id, link, this.deps.getRtcConfiguration());
      if (this.early.link === link) peer.pending = this.early.candidates;
      this.early = { link: '', candidates: [] };
    }
    const current = peer, type = signal.type;
    current.incoming = current.incoming.then(async () => {
      if (!this.active(id, current, epoch)) return;
      if (type === 'candidate') {
        if (!current.pc.remoteDescription) current.pending.push(signal.candidate ?? null);
        else await current.pc.addIceCandidate(signal.candidate ?? undefined);
        return;
      }
      await current.pc.setRemoteDescription(withMusicOpus({ type, sdp: signal.sdp }));
      if (!this.active(id, current, epoch)) return;
      for (const candidate of current.pending.splice(0)) {
        if (!this.active(id, current, epoch)) return;
        await current.pc.addIceCandidate(candidate ?? undefined);
      }
      if (type === 'offer') {
        for (const transceiver of current.pc.getTransceivers()) transceiver.direction = 'sendrecv';
        await this.sendPlugins(current);
        if (!this.active(id, current, epoch)) return;
        const answer = withMusicOpus(await current.pc.createAnswer());
        if (!this.active(id, current, epoch)) return;
        await current.pc.setLocalDescription(answer);
        if (this.active(id, current, epoch)) this.deps.sendSignal({ targetUserId: id, type: 'answer', link: current.link, sdp: current.pc.localDescription?.sdp ?? answer.sdp });
      }
    }).catch(error => { if (this.active(id, current, epoch)) this.error(error); });
  }
  private error(error: unknown) { this.deps.onError?.(error instanceof Error ? error : new Error('Private monitor negotiation failed')); }
  private close(id: string) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    if (peer.timer) clearTimeout(peer.timer);
    peer.pc.ontrack = null; peer.pc.onicecandidate = null; peer.pc.onconnectionstatechange = null; peer.pc.close();
    if (this.state.userId === this.state.ownerId) this.deps.onPluginStream?.(id, null);
  }
  private reset() {
    this.epoch++;
    for (const id of [...this.peers.keys()]) this.close(id);
    this.deps.onAudioStream(null);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.reset(); this.unsubscribe();
  }
}
