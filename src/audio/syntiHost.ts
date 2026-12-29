/**
 * syntisamplerMONK · Haupt-Thread-Seite des Klangerzeugers
 * ========================================================
 * Hält den gewünschten Zustand (Klang, Pads, Muster) und bringt ihn ins
 * V2-Worklet: Wellentabellen einmal, Klänge dekodiert und vorab, danach nur
 * noch kleine Nachrichten. Ein neu aufgebauter Prozessor bekommt alles noch
 * einmal (`resend`).
 *
 * Klänge werden geladen, sobald sie im Stand stehen – nicht erst beim ersten
 * Schlag. Muster laufen im Worklet; dieser Teil hat keinen Takt.
 */
import { DX7_PRESETS } from '../core/instrument/dx7Presets';
import { buildSyntiSample, type SyntiSample } from '../core/instrument/synti/sampleData';
import { sanitizePatch, type SyntiPatch } from '../core/instrument/synti/patch';
import { sliceBounds, type SliceMode } from '../core/sampler/slices';
import { syntiSampleUrls, type SyntiState } from '../core/instrument/synti/settings';
import type { SyntiMessage, SyntiPattern } from '../core/instrument/synti/syntiBank';
import { createSyntiTables } from '../core/instrument/synti/tables';
import { renderTexture } from '../core/instrument/synti/textures';

/** Höchste Länge eines Klangs im Worklet (Speicher auf Handys). */
const MAX_SECONDS = 120;

export interface DecodedSample { left: Float32Array; right: Float32Array | null; sampleRate: number }

export interface SyntiHostDeps {
  post(message: SyntiMessage, transfer?: Transferable[]): boolean;
  /** Baut den Ausgang bei Bedarf auf. */
  connect(): Promise<boolean>;
  isConnected(): boolean;
  /** Darf dieses Gerät den Kanal des Plugins bespielen? */
  canPlay(): boolean;
  /** Dekodiert eine URL; Kopien, die der Host behalten darf. */
  decode(url: string): Promise<DecodedSample | null>;
}

/** Anzeige-Punkte der Wellenform je Klang. */
const PEAKS = 240;

function peaksOf(x: Float32Array): Float32Array {
  const out = new Float32Array(PEAKS), step = x.length / PEAKS;
  for (let i = 0; i < PEAKS; i++) {
    for (let k = Math.floor(i * step), end = Math.floor((i + 1) * step); k < end; k++) out[i] = Math.max(out[i], Math.abs(x[k]));
  }
  return out;
}

const trim = (s: DecodedSample): DecodedSample => {
  const max = Math.round(MAX_SECONDS * s.sampleRate);
  return s.left.length <= max ? s : { left: s.left.slice(0, max), right: s.right?.slice(0, max) ?? null, sampleRate: s.sampleRate };
};

export type SyntiSampleStatus = 'loading' | 'ready' | 'failed';

const transferables = (s: SyntiSample): Transferable[] => {
  const buffers = new Set<ArrayBuffer>();
  for (const list of [s.left, s.right ?? []]) for (const level of list) buffers.add(level.buffer as ArrayBuffer);
  return [...buffers];
};

export class SyntiHost {
  private state: Pick<SyntiState, 'patch' | 'pads'> = { patch: sanitizePatch({}), pads: [] };
  private pattern: SyntiPattern | null = null;
  /** Halter oder gültige Delegation: Muster laufen auf diesem Gerät. */
  private owned = false;
  private live = false;
  /** Im Worklet vorhandene bzw. unterwegs befindliche Klänge. */
  private readonly status = new Map<string, SyntiSampleStatus>();
  private readonly peakCache = new Map<string, Float32Array>();
  private readonly listeners = new Set<() => void>();
  private readonly stepListeners = new Set<(abs: number) => void>();
  private patchJson = '';
  private padsJson = '';
  private playing = true;
  private patternJson = '';

  constructor(private readonly deps: SyntiHostDeps) {}

  /** Neuer Stand aus der Session. `playing` = ▶ (■ hält Muster und Stimmen an). */
  apply(state: SyntiState, playing: boolean): void {
    this.state = { patch: state.patch, pads: state.pads };
    this.pattern = playing ? state.pattern : null;
    if (this.playing && !playing) this.stop(true);
    this.playing = playing;
    if (this.owned) this.push();
    else if (this.live) this.sendState();
  }

  setOwned(owned: boolean): void {
    if (this.owned === owned) return;
    this.owned = owned;
    if (owned) this.push(); else this.halt(true);
  }

  /** Rechte am Kanal haben sich geändert (Quelle an-/abgemeldet, Mixer übergeben). */
  refresh(): void {
    if (this.owned) this.push();
  }

  private push(): void {
    if (!this.deps.canPlay()) { this.sendPattern(null); return; }
    if (this.live && this.deps.isConnected()) { this.sendState(); return; }
    void this.ensureLive().then((ok) => { if (ok && this.owned && this.deps.canPlay()) this.sendState(); });
  }

  private connecting: Promise<boolean> | null = null;
  private async ensureLive(): Promise<boolean> {
    if (this.live && this.deps.isConnected()) return true;
    this.connecting ??= this.deps.connect().finally(() => { this.connecting = null; });
    if (!(await this.connecting)) return false;
    if (!this.live) {
      this.live = true;
      const data = createSyntiTables();
      this.deps.post({ kind: 'tables', data }, [data.buffer as ArrayBuffer]);
      this.patchJson = ''; this.padsJson = ''; this.patternJson = '';
      this.sendState();
    }
    return true;
  }

  /** Der Ausgang wurde neu aufgebaut: das Worklet weiß nichts mehr. */
  resend(): void {
    this.live = false;
    this.status.clear();
    if (this.owned) this.push();
  }

  private sendState(): void {
    if (!this.live) return;
    const { patch, pads } = this.state;
    const patchJson = JSON.stringify(patch), padsJson = JSON.stringify(pads);
    if (patchJson !== this.patchJson || padsJson !== this.padsJson) {
      if (padsJson !== this.padsJson) this.deps.post({ kind: 'pads', pads });
      if (patchJson !== this.patchJson) this.sendPatch(patch);
      this.patchJson = patchJson; this.padsJson = padsJson;
      this.loadSamples();
    }
    this.sendPattern(this.owned && this.deps.canPlay() ? this.pattern : null);
  }

  private sendPatch(patch: SyntiPatch): void {
    const fm = patch.layers.map((l) => (l.source === 'fm' ? l.fmPatch ?? DX7_PRESETS[l.fm] ?? DX7_PRESETS[0] : null));
    this.deps.post({ kind: 'patch', patch, fm });
  }

  private sendPattern(pattern: SyntiPattern | null): void {
    if (!this.live) return;
    const json = JSON.stringify(pattern);
    if (json === this.patternJson) return;
    this.patternJson = json;
    this.deps.post({ kind: 'pattern', pattern });
    if (!pattern) this.stepListeners.forEach((l) => l(-1));
  }

  private loadSamples(): void {
    const wanted = syntiSampleUrls(this.state);
    for (const [url, state] of this.status) {
      if (wanted.has(url)) continue;
      this.status.delete(url);
      this.peakCache.delete(url);
      if (state === 'ready') this.deps.post({ kind: 'drop', id: url });
    }
    for (const url of wanted) if (!this.status.has(url)) void this.loadSample(url);
  }

  private setStatus(url: string, status: SyntiSampleStatus): void {
    this.status.set(url, status);
    this.listeners.forEach((l) => l());
  }

  private async loadSample(url: string): Promise<void> {
    this.setStatus(url, 'loading');
    try {
      const own = renderTexture(url);
      const raw = own ? { left: own[0], right: own[1], sampleRate: 48000 } : await this.deps.decode(url);
      // Inzwischen nicht mehr gebraucht oder neuer Prozessor: verwerfen.
      if (this.status.get(url) !== 'loading') return;
      if (!raw || raw.left.length < 2) throw new Error('kein Ton in der Datei');
      const { left, right, sampleRate } = trim(raw);
      const sample = buildSyntiSample(left, right, sampleRate);
      this.peakCache.set(url, peaksOf(left));
      this.deps.post({ kind: 'sample', id: url, sample }, transferables(sample));
      this.setStatus(url, 'ready');
    } catch (e) {
      if (this.status.get(url) !== 'loading') return;
      console.warn('[synti] Klang nicht ladbar:', (e as Error).message);
      this.setStatus(url, 'failed');
    }
  }

  sampleStatus(url: string | undefined): SyntiSampleStatus | null {
    return url ? this.status.get(url) ?? null : null;
  }

  /** Wellenform zur Anzeige; `null`, solange der Klang lädt. */
  peaks(url: string | undefined): Float32Array | null {
    return url ? this.peakCache.get(url) ?? null : null;
  }

  /** Slice-Grenzen 0..1 im Klang – an Anschlägen oder in gleiche Teile. */
  async slice(url: string, mode: SliceMode, from: number, to: number): Promise<number[]> {
    if (mode !== 'auto') return sliceBounds(mode, new Float32Array(0), 48000, from, to);
    const raw = await this.deps.decode(url);
    if (!raw) throw new Error('Klang nicht lesbar');
    const { left, right, sampleRate } = trim(raw);
    if (right) for (let i = 0; i < left.length; i++) left[i] = (left[i] + right[i]) * 0.5;
    return sliceBounds(mode, left, sampleRate, from, to);
  }

  /** Derselbe Klang unter neuer Adresse: kein neues Laden, keine Lücke. */
  rename(from: string, to: string): void {
    if (this.status.get(from) !== 'ready' || this.status.has(to)) return;
    this.status.delete(from);
    this.status.set(to, 'ready');
    const peaks = this.peakCache.get(from);
    if (peaks) { this.peakCache.delete(from); this.peakCache.set(to, peaks); }
    this.deps.post({ kind: 'rename', from, id: to });
  }

  /** Änderungen am Ladezustand der Klänge. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // --- Spielen ---------------------------------------------------------------

  private async play(message: SyntiMessage): Promise<void> {
    if (!this.deps.canPlay()) return;
    if (this.live && this.deps.isConnected()) { this.deps.post(message); return; }
    if (await this.ensureLive()) this.deps.post(message);
  }

  /** `gate` in Sekunden: die Note löst sich selbst. */
  noteOn(note: number, velocity = 0.85, gate?: number): Promise<void> {
    return this.play({ kind: 'note', on: true, note, velocity, gate });
  }

  noteOff(note: number): void {
    if (this.live) this.deps.post({ kind: 'note', on: false, note });
  }

  pad(slot: number, velocity = 0.9, semis = 0): Promise<void> {
    return this.play({ kind: 'pad', on: true, slot, velocity, semis });
  }

  /** Alle Stimmen aus; `kill` leert auch Hall und Echo. */
  stop(kill = false): void {
    if (this.live) this.deps.post({ kind: 'stop', kill });
  }

  private halt(kill: boolean): void {
    this.sendPattern(null);
    this.stop(kill);
  }

  // --- Schrittanzeige ----------------------------------------------------------

  /** Absoluter 16tel-Schritt des Musters; -1 = angehalten. */
  onStep(listener: (abs: number) => void): () => void {
    this.stepListeners.add(listener);
    return () => { this.stepListeners.delete(listener); };
  }

  emitStep(abs: number): void {
    this.stepListeners.forEach((l) => l(abs));
  }
}
