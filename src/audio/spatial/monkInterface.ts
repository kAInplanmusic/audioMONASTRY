/**
 * TODO 5.3: Anschluss an das virtuelle Testgerät „MONK Interface“
 * (Repo virtual-spatialMONK, dort steht auch das Protokoll).
 *
 * - Verbraucher der internen `VirtualSpatialOutput`: alle 12/16/24/32
 *   Satelliten-Gerätekanäle gehen unverändert über einen lokalen WebSocket
 *   (nur 127.0.0.1). Subs kennt das Gerät nicht, sie werden nicht übertragen.
 * - Rückweg: das Gerät meldet Peak/RMS je Ausgang. Solange es läuft, zeigt die
 *   vorhandene Live-Anzeige diese Gerätewerte statt der internen Messung.
 * - Auswahl wie jede Soundkarte (Einstellungen → „Ausgabe (Soundkarte)“); der
 *   Eintrag erscheint nur, solange das Programm auf diesem Rechner antwortet.
 * - Privat je Browser. Main, PA, DJ-Stereo, Kopfhörer und Session bleiben unberührt.
 */
import { openBrowserWebSocket } from '../../core/transport/browserWebSocket';
import type { RoomMonitorPlan } from '../../core/spatial/v2/roomMonitorPlan';
import type { PostRouterSnapshot } from '../../core/spatial/v2/postRouterMeter';
import { resolveRoomOutputRouting } from '../../core/spatial/v2/outputAdapter';
import { virtualOutputRouting, VSO_BLOCK, type VirtualSpatialOutputConsumer } from '../../core/spatial/v2/virtualSpatialOutput';

/** Eintrag in den Soundkarten-Listen (kein Browser-Gerät). */
export const MONK_INTERFACE_ID = 'monk-interface';
/** Dieselbe Karte als Betriebssystem-Gerät: der Browser gäbe dort nur Stereo aus, deshalb nicht doppelt listen. */
export const isMonkInterfaceCard = (label: string): boolean => /^MONK Interface\b/.test(label);
const MONK_INTERFACE_URL = 'ws://127.0.0.1:47040/';
const MAGIC = 0x314b4e4d; // "MNK1"
const HEADER_BYTES = 16;
/** 4 × 128 Frames je Nachricht. */
const BLOCKS_PER_MESSAGE = 4;
const RETRY_MS = 2000;
const PROBE_MS = 3000;
/** Ohne Gerätemeldung länger als das gilt der Kanal als getrennt. */
const METER_STALE_MS = 1000;
/** Rückstau: lieber Blöcke auslassen (wird gezählt) als Verzug aufbauen. */
const MAX_BUFFERED_MS = 200;

export type MonkInterfaceStatus = 'off' | 'waiting' | 'connecting' | 'connected';
export interface MonkInterfaceState {
  /** Das Programm antwortet auf diesem Rechner. */
  available: boolean;
  enabled: boolean; status: MonkInterfaceStatus; channels: number;
  latencyMs: number | null; notice: string | null;
}
/** Laufender Spatial-Monitor als Quelle; Teilmenge von `LocalV2SpatialMonitorController`. */
export interface MonkInterfaceSource {
  subscribeVirtualOutput(consumer: VirtualSpatialOutputConsumer): () => void;
  setDeviceMeter(meter: ((snap: PostRouterSnapshot) => PostRouterSnapshot) | null): void;
}
interface DeviceMeter { peak: number[]; rms: number[]; active: boolean[]; clipped: boolean[]; underruns: number; latencyMs: number; at: number }

/** Raum für die Anzeige des Geräts: Lautsprecher je Gerätekanal (SSOT bleibt der Session-Raum). */
export function monkInterfaceRoom(p: RoomMonitorPlan) {
  const speakers: ({ id: string; x: number; y: number } | null)[] = Array.from({ length: p.count }, () => null);
  deviceChannelMap(p).forEach((dev, bus) => {
    const s = p.plan.satellites[bus];
    if (dev !== null) speakers[dev] = { id: s.id, x: s.positionM.x, y: s.positionM.y };
  });
  return { widthM: p.plan.room.widthM, depthM: p.plan.room.depthM, listener: p.plan.listenerM, speakers };
}
function deviceChannelMap(p: RoomMonitorPlan): (number | null)[] {
  return virtualOutputRouting(resolveRoomOutputRouting(p, p.count), p.count);
}

export class MonkInterfaceLink {
  private state: MonkInterfaceState = { available: false, enabled: false, status: 'off', channels: 0, latencyMs: null, notice: null };
  private readonly listeners = new Set<(s: MonkInterfaceState) => void>();
  private source: MonkInterfaceSource | null = null;
  private sampleRate = 0;
  private plan: RoomMonitorPlan | null = null;
  private map: (number | null)[] = [];
  private roomKey = '';
  private ws: WebSocket | null = null;
  private probe: WebSocket | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private watchers = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;
  private meter: DeviceMeter | null = null;
  private pcm: Float32Array<ArrayBuffer> = new Float32Array(0);
  private header = new Uint32Array(4);
  private filled = 0;
  private sequence = 0;

  constructor(private readonly url = MONK_INTERFACE_URL) {}

  getState = (): MonkInterfaceState => this.state;
  subscribe = (l: (s: MonkInterfaceState) => void): (() => void) => {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  };
  private emit(patch: Partial<MonkInterfaceState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  /** Als Ausgabe gewählt und erreichbar: der Spatial-Monitor soll laufen. */
  isWanted = (): boolean => this.state.enabled && this.state.available;

  setEnabled(enabled: boolean): void {
    if (enabled === this.state.enabled) return;
    this.emit({ enabled, notice: null, status: enabled ? 'waiting' : 'off' });
    if (enabled) this.connect(); else this.close();
    this.syncProbe();
  }
  /**
   * Nach dem Gerät suchen, solange eine Soundkarten-Liste offen ist. Nur auf
   * Linux-Rechnern (anderswo gibt es das Programm nicht): Browser fragen beim
   * ersten Zugriff auf ein lokales Programm um Erlaubnis.
   */
  watch(): () => void {
    const ua = globalThis.navigator?.userAgent ?? '';
    if (!/linux/i.test(ua) || /android/i.test(ua)) return () => {};
    this.watchers++; this.syncProbe();
    let on = true;
    return () => { if (on) { on = false; this.watchers--; this.syncProbe(); } };
  }
  private syncProbe(): void {
    const wanted = this.watchers > 0 || this.state.enabled;
    if (wanted && this.probeTimer === null) {
      this.probeTimer = setInterval(() => this.runProbe(), PROBE_MS);
      this.runProbe();
    } else if (!wanted && this.probeTimer !== null) {
      clearInterval(this.probeTimer); this.probeTimer = null;
      this.endProbe();
    }
  }
  /** Kurz verbinden, Begrüßung abwarten, wieder schließen (belegt die Karte nicht). */
  private runProbe(): void {
    if (this.ws || this.retry !== null || this.probe) return;
    let ws: WebSocket;
    try { ws = openBrowserWebSocket(this.url); } catch { this.setAvailable(false); return; }
    this.probe = ws;
    ws.onmessage = (e) => { if (this.probe === ws && isHello(e.data)) { this.endProbe(); this.setAvailable(true); } };
    ws.onclose = () => { if (this.probe === ws) { this.probe = null; this.setAvailable(false); } };
  }
  private endProbe(): void {
    const ws = this.probe; this.probe = null;
    if (ws) { ws.onmessage = ws.onclose = null; try { ws.close(); } catch { /* schon zu */ } }
  }
  private setAvailable(available: boolean): void {
    if (available !== this.state.available) this.emit({ available });
  }
  /** Spatial-Monitor läuft (neu): Kanalzahl/Rate/Raum an das Gerät geben. */
  attach(source: MonkInterfaceSource, plan: RoomMonitorPlan, sampleRate: number): void {
    this.detach();
    this.source = source; this.sampleRate = sampleRate;
    this.setPlan(plan);
    this.connect();
  }
  /** Spatial-Monitor endet: Gerät freigeben, interne Anzeige wiederherstellen. */
  detach(): void {
    if (!this.source) return;
    this.close();
    this.source = null; this.plan = null; this.roomKey = '';
    if (this.state.enabled) this.emit({ status: 'waiting' });
  }
  /** Raum/Zuordnung geändert, gleiche Kanalzahl. */
  updatePlan(plan: RoomMonitorPlan): void {
    if (!this.source || plan.count !== this.plan?.count) return;
    if (this.setPlan(plan) && this.state.status === 'connected')
      this.ws?.send(JSON.stringify({ type: 'room', room: monkInterfaceRoom(plan) }));
  }
  private setPlan(plan: RoomMonitorPlan): boolean {
    const key = JSON.stringify([plan.key, plan.deviceChannels, plan.plan.listenerM]);
    if (key === this.roomKey) return false;
    this.roomKey = key; this.plan = plan; this.map = deviceChannelMap(plan);
    return true;
  }

  private connect(): void {
    if (!this.state.enabled || !this.source || !this.plan || this.ws) return;
    this.endProbe();
    this.emit({ status: 'connecting' });
    let greeted = false;
    let ws: WebSocket;
    try { ws = openBrowserWebSocket(this.url); } catch (e) { this.lost((e as Error).message); return; }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (this.ws !== ws || !this.plan) return;
      ws.send(JSON.stringify({ type: 'open', version: 1, channels: this.plan.count,
        sampleRate: this.sampleRate, room: monkInterfaceRoom(this.plan) }));
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws || typeof e.data !== 'string') return;
      if (isHello(e.data)) { greeted = true; this.setAvailable(true); } else this.receive(e.data);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.lost('MONK Interface nicht erreichbar');
      if (!greeted) this.setAvailable(false);
    };
  }
  private receive(text: string): void {
    let m: Record<string, unknown>;
    try { m = JSON.parse(text) as Record<string, unknown>; } catch { return; }
    const n = this.plan?.count ?? 0;
    if (m.type === 'opened' && m.channels === n && m.sampleRate === this.sampleRate) this.start(n);
    else if (m.type === 'meter') {
      const { peak, rms, active, clipped } = m as unknown as DeviceMeter;
      if ([peak, rms, active, clipped].some((a) => !Array.isArray(a) || a.length !== n)) return;
      const latencyMs = Number(m.latencyMs) || 0;
      this.meter = { peak, rms, active, clipped, underruns: Number(m.underruns) || 0, latencyMs, at: performance.now() };
      if (Math.abs(latencyMs - (this.state.latencyMs ?? -99)) >= 5) this.emit({ latencyMs });
    } else if (m.type === 'error' || m.type === 'device-lost') this.lost(String(m.reason ?? 'Gerät nicht verfügbar'));
  }
  private start(n: number): void {
    const source = this.source;
    if (!source || this.unsubscribe) return;
    this.pcm = new Float32Array(HEADER_BYTES / 4 + n * VSO_BLOCK * BLOCKS_PER_MESSAGE);
    this.header = new Uint32Array(this.pcm.buffer, 0, 4);
    this.filled = 0; this.sequence = 0; this.meter = null;
    try { this.unsubscribe = source.subscribeVirtualOutput((b) => this.push(b.channels, n)); }
    catch (e) { this.lost((e as Error).message); return; }
    source.setDeviceMeter((snap) => this.merge(snap));
    this.emit({ status: 'connected', channels: n, notice: null });
  }
  /** Haupt-Thread; ein vorbelegter Puffer, `send` kopiert. */
  private push(channels: readonly Float32Array[], n: number): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    const frames = VSO_BLOCK * BLOCKS_PER_MESSAGE;
    for (let c = 0; c < n; c++) this.pcm.set(channels[c], HEADER_BYTES / 4 + c * frames + this.filled * VSO_BLOCK);
    if (++this.filled < BLOCKS_PER_MESSAGE) return;
    this.filled = 0;
    const seq = this.sequence++;
    if (ws.bufferedAmount > this.sampleRate * n * 4 * MAX_BUFFERED_MS / 1000) return; // Lücke zählt das Gerät
    this.header[0] = MAGIC; this.header[1] = n; this.header[2] = frames; this.header[3] = seq;
    ws.send(this.pcm);
  }
  /** Gerätewerte (Gerätekanal) auf die Buskanäle der Anzeige legen; Mute/Zuordnung bleiben. */
  private merge(snap: PostRouterSnapshot): PostRouterSnapshot {
    const m = this.meter;
    const fresh = m !== null && performance.now() - m.at < METER_STALE_MS;
    return {
      ...snap, underruns: fresh ? m.underruns : snap.underruns, latencyMs: fresh ? m.latencyMs : null,
      channels: snap.channels.map((c) => {
        const d = this.map[c.channel];
        if (!fresh || d === null || d === undefined)
          return { ...c, peak: 0, rms: 0, active: false, clipped: false, disconnected: c.disconnected || !fresh };
        return { ...c, peak: m.peak[d], rms: Math.min(m.rms[d], m.peak[d]), active: m.active[d], clipped: m.clipped[d] };
      }),
    };
  }
  private lost(notice: string): void {
    this.close();
    if (!this.state.enabled) return;
    this.emit({ status: 'connecting', notice, latencyMs: null });
    this.retry = setTimeout(() => { this.retry = null; this.connect(); }, RETRY_MS);
  }
  private close(): void {
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    this.unsubscribe?.(); this.unsubscribe = null;
    this.source?.setDeviceMeter(null);
    this.meter = null;
    const ws = this.ws; this.ws = null;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; try { ws.close(); } catch { /* schon zu */ } }
    if (this.state.channels || this.state.latencyMs !== null) this.emit({ channels: 0, latencyMs: null });
  }
}

function isHello(data: unknown): boolean {
  try { return typeof data === 'string' && (JSON.parse(data) as { type?: unknown }).type === 'hello'; } catch { return false; }
}

/** Eine Verbindung je Browser. */
export const monkInterface = new MonkInterfaceLink();
