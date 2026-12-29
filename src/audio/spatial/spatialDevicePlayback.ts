/**
 * Musik des Spatial-Ausgangs auf das gewählte Gerät dieses Rechners (TODO 5.4).
 * Kette: `VirtualSpatialOutput` (alle Satelliten und Subs) → gemessene Korrektur
 * → Taktausgleich/Ratenwandlung → Gerät. Startet nur auf Knopfdruck und nur, wenn
 * jeder Kanal bestätigt ist. Ändert sich Gerät, Rate, Anschluss oder Kanalzahl, stoppt sie;
 * nie ein stiller Wechsel auf ein anderes Gerät. Main, PA und Kopfhörer bleiben unberührt.
 */
import { logicalChannelIds, type SpeakerCorrection } from '../../core/spatial/v2/deviceProfile';
import { DriftController, DriftResampler } from '../../core/spatial/v2/driftResampler';
import { SpatialOutputRouter, spatialOutputWidth, type SpatialOutputAdapter, type SpatialOutputConfig } from '../../core/spatial/v2/outputAdapter';
import { SpeakerCorrectionStage } from '../../core/spatial/v2/speakerCorrection';
import type { SpatialRoomSetup } from '../../core/spatial/v2/roomSetup';
import { VSO_BLOCK, type VirtualSpatialOutputConsumer } from '../../core/spatial/v2/virtualSpatialOutput';

/** Vorrat am Gerät: überbrückt Pausen des Haupt-Threads. */
export const DEVICE_LEAD_S = 0.15;
export const DEVICE_BLOCK = 1024;
const FADE_IN_S = 1;
/** Mehr Vorrat als das (z. B. nach einer langen Pause) wird ausgelassen statt als Verzug behalten. */
const MAX_EXTRA_S = 0.2;
const MAX_GAP_BLOCKS = 32;

export interface DevicePlaybackSource { subscribeVirtualOutput(consumer: VirtualSpatialOutputConsumer): () => void }
export interface DevicePlaybackState {
  /** Spatial-Monitor läuft auf diesem Rechner. */
  ready: boolean; status: 'off' | 'starting' | 'playing'; notice: string | null;
  latencyMs: number | null; driftPpm: number; underruns: number; gaps: number;
}

/** Alles, was die laufende Verbindung bestimmt; ändert es sich, wird gestoppt. */
function routeKey(room: SpatialRoomSetup): string | null {
  const key = room.output?.activeKey, profile = key ? room.output!.profiles[key] : undefined;
  if (!profile) return null;
  return JSON.stringify([key, room.satellites, room.subs, profile.sampleRate,
    logicalChannelIds(room.satellites, room.subs).map((c) => (profile.ports[c]?.confirmed ? profile.ports[c].port : null))]);
}
function corrections(room: SpatialRoomSetup): (SpeakerCorrection | undefined)[] {
  const profile = room.output?.activeKey ? room.output.profiles[room.output.activeKey] : undefined;
  const cal = profile?.calibration;
  return logicalChannelIds(room.satellites, room.subs).map((c) => (cal?.enabled ? cal.channels[c] : undefined));
}

export class SpatialDevicePlayback {
  private state: DevicePlaybackState = { ready: false, status: 'off', notice: null, latencyMs: null, driftPpm: 0, underruns: 0, gaps: 0 };
  private readonly listeners = new Set<() => void>();
  private source: DevicePlaybackSource | null = null;
  private sampleRate = 0;
  private run: { router: SpatialOutputRouter; off: () => void; config: SpatialOutputConfig; route: string; correctionKey: string;
    stage: SpeakerCorrectionStage; resampler: DriftResampler; drift: DriftController;
    corrected: Float32Array[]; silence: Float32Array[]; out: Float32Array[]; block: Float32Array[]; filled: number;
    fade: number; expected: number; gaps: number; blocks: number } | null = null;
  private attempt = 0;

  getState = (): DevicePlaybackState => this.state;
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  private emit(patch: Partial<DevicePlaybackState>): void { this.state = { ...this.state, ...patch }; for (const l of this.listeners) l(); }

  attach(source: DevicePlaybackSource, sampleRate: number): void {
    this.detach();
    this.source = source; this.sampleRate = sampleRate;
    this.emit({ ready: true });
  }
  /** Monitor endet oder wird neu aufgebaut. */
  detach(): void {
    if (this.state.status !== 'off') this.stop('Der Spatial-Monitor wurde beendet oder neu aufgebaut. Bitte neu starten.');
    this.source = null;
    if (this.state.ready) this.emit({ ready: false });
  }

  async start(adapter: SpatialOutputAdapter, config: SpatialOutputConfig, room: SpatialRoomSetup): Promise<void> {
    const source = this.source, route = routeKey(room);
    if (!source || !route || this.state.status !== 'off') return;
    const attempt = ++this.attempt;
    const router = new SpatialOutputRouter();
    this.emit({ status: 'starting', notice: null, latencyMs: null, driftPpm: 0, underruns: 0, gaps: 0 });
    try { await router.activate(adapter, config); } catch (e) {
      await router.stop().catch(() => undefined);
      if (attempt === this.attempt) this.emit({ status: 'off', notice: `Gerät nicht nutzbar: ${(e as Error).message}` });
      return;
    }
    if (attempt !== this.attempt || this.source !== source) { await router.stop(); return; }
    const width = spatialOutputWidth(config), planes = (n: number) => Array.from({ length: width }, () => new Float32Array(n));
    const resampler = new DriftResampler(width, this.sampleRate, config.sampleRate, VSO_BLOCK);
    const list = corrections(room);
    this.run = { router, off: () => undefined, config, route, correctionKey: JSON.stringify(list),
      stage: new SpeakerCorrectionStage(width, this.sampleRate, list), resampler, drift: new DriftController(DEVICE_LEAD_S),
      corrected: planes(VSO_BLOCK), silence: planes(VSO_BLOCK), out: planes(config.blockSize + resampler.maxOutput), block: planes(config.blockSize),
      filled: 0, fade: 0, expected: -1, gaps: 0, blocks: 0 };
    try { this.run.off = source.subscribeVirtualOutput((b) => this.push(b.sequence, b.channels)); }
    catch (e) { this.stop((e as Error).message); return; }
    this.emit({ status: 'playing' });
  }

  /** Session-Raum hat sich geändert: Korrektur übernehmen oder bei anderer Verkabelung stoppen. */
  updateRoom(room: SpatialRoomSetup): void {
    const run = this.run;
    if (!run) return;
    if (routeKey(room) !== run.route) { this.stop('Gerät, Rate, Anschlüsse oder Kanalzahl geändert: Ausgabe gestoppt.'); return; }
    const list = corrections(room), key = JSON.stringify(list);
    if (key !== run.correctionKey) { run.correctionKey = key; run.stage.set(list); }
  }

  stop(notice: string | null = null): void {
    this.attempt++;
    const run = this.run;
    this.run = null;
    run?.off();
    if (run) void this.release(run.router, run.block, run.config.blockSize);
    if (this.state.status !== 'off') this.emit({ status: 'off', notice, latencyMs: null, driftPpm: 0 });
  }
  /** Letzten Wert je Kanal ausklingen lassen, Vorrat abspielen, Gerät freigeben. */
  private async release(router: SpatialOutputRouter, block: Float32Array[], n: number): Promise<void> {
    try {
      const queued = router.stats()?.queuedMs ?? 0;
      if (queued > 0) {
        await router.send(block.map((ch) => { const last = ch[n - 1]; return Float32Array.from({ length: n }, (_, i) => last * (1 - (i + 1) / n)); }));
        await new Promise((resolve) => setTimeout(resolve, queued + 50));
      }
    } catch { /* Gerät schon weg */ }
    await router.stop().catch(() => undefined);
  }

  private push(sequence: number, channels: readonly Float32Array[]): void {
    const run = this.run;
    if (!run) return;
    if (channels.length !== run.block.length) { this.stop('Kanalzahl geändert: Ausgabe gestoppt.'); return; }
    const gap = run.expected < 0 ? 0 : Math.max(0, sequence - run.expected);
    run.expected = sequence + 1; run.gaps += gap;
    for (let g = 0; g < Math.min(gap, MAX_GAP_BLOCKS) && this.run === run; g++) this.feed(run, run.silence);
    if (this.run === run) this.feed(run, channels);
  }
  private feed(run: NonNullable<SpatialDevicePlayback['run']>, input: readonly Float32Array[]): void {
    run.stage.process(input, VSO_BLOCK, run.corrected);
    const total = FADE_IN_S * this.sampleRate;
    if (run.fade < total) {
      for (const ch of run.corrected) for (let i = 0; i < VSO_BLOCK; i++) ch[i] *= Math.min(1, (run.fade + i) / total);
      run.fade += VSO_BLOCK;
    }
    run.filled += run.resampler.process(run.corrected, VSO_BLOCK, run.drift.ppm, run.out, run.filled);
    const n = run.config.blockSize;
    if (run.filled < n) return;
    run.out.forEach((ch, c) => { run.block[c].set(ch.subarray(0, n)); ch.copyWithin(0, n, run.filled); });
    run.filled -= n;
    const queued = run.router.stats()?.queuedMs ?? null;
    if (queued !== null && queued / 1000 > DEVICE_LEAD_S + MAX_EXTRA_S) { run.gaps++; return; }
    run.router.send(run.block).catch((e: Error) => { if (this.run === run) this.stop(`Gerät verloren: ${e.message}`); });
    if (this.run !== run) return;
    const stats = run.router.stats();
    if (stats && stats.queuedMs != null) run.drift.update(stats.queuedMs / 1000, n / run.config.sampleRate);
    // Anzeige rund einmal je Sekunde.
    if (stats && ++run.blocks % Math.round(run.config.sampleRate / n) === 0)
      this.emit({ latencyMs: stats.latencyMs === null ? null : Math.round(stats.latencyMs), driftPpm: Math.round(run.drift.ppm), underruns: stats.underruns, gaps: run.gaps });
  }
}

/** Ein Gerät je Browser. */
export const spatialDevicePlayback = new SpatialDevicePlayback();
