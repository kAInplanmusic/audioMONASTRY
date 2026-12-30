/**
 * drumsamplerMONK · Verbindung zum Audio-Thread
 * =============================================
 * Hält das Muster des Halters im Prozessor und lädt alle Klänge des Kits und der Schritte vorab,
 * damit jeder Schlag samplegenau kommt – auch der erste und auch bei beschäftigter Oberfläche.
 */
import { DRUM_KITS } from '../data/drumKits';
import { drumKitSampleId, drumPattern, padSampleId, type DrumPattern, type DrumSequence } from '../core/sampler/drumSequence';

export interface DrumClip { data: Float32Array; sampleRate: number }
export interface DrumHostDeps {
  canPlay(): boolean;
  connect(): Promise<boolean>;
  post(pattern: DrumPattern | null): void;
  has(id: string): boolean;
  load(id: string, clip: DrumClip): void;
  kitSound(kit: string, soundId: string): Promise<DrumClip | null>;
  sample(url: string): Promise<DrumClip | null>;
}

export class DrumHost {
  private seq: DrumSequence | null = null;
  private sent = '';
  private readonly loading = new Set<string>();
  private readonly stepListeners = new Set<(abs: number) => void>();

  constructor(private readonly deps: DrumHostDeps) {}

  /** Muster des Halters; `null` beim Abgeben. */
  set(seq: DrumSequence | null): void { this.seq = seq; this.push(); }

  /** Rechte am Kanal haben sich geändert. */
  refresh(): void { this.push(); }

  /** Der Ausgang wurde neu aufgebaut: der Prozessor weiß nichts mehr. */
  resend(): void { this.sent = ''; this.push(); }

  private push(): void {
    const seq = this.deps.canPlay() ? this.seq : null;
    if (!seq) { this.send(null); return; }
    void this.deps.connect().then((ok) => {
      if (!ok || this.seq !== seq || !this.deps.canPlay()) return;
      this.send(drumPattern(seq));
      for (const sound of DRUM_KITS.find((k) => k.id === seq.kit)?.sounds ?? []) this.load(drumKitSampleId(seq.kit, sound.id), () => this.deps.kitSound(seq.kit, sound.id));
      for (const hits of seq.steps) for (const { url } of hits) if (url) this.load(padSampleId(url), () => this.deps.sample(url));
    });
  }

  private send(pattern: DrumPattern | null): void {
    const json = pattern ? JSON.stringify(pattern) : '';
    if (json === this.sent) return;
    this.sent = json;
    this.deps.post(pattern);
  }

  private load(id: string, read: () => Promise<DrumClip | null>): void {
    if (this.loading.has(id) || this.deps.has(id)) return;
    this.loading.add(id);
    void read()
      .then((clip) => { if (clip && !this.deps.has(id)) this.deps.load(id, clip); })
      .catch((e: unknown) => console.warn('[drum] Klang nicht ladbar:', (e as Error).message))
      .finally(() => this.loading.delete(id));
  }

  /** Laufender Schritt (absolute 16tel-Position). */
  onStep(listener: (abs: number) => void): () => void {
    this.stepListeners.add(listener);
    return () => { this.stepListeners.delete(listener); };
  }
  emitStep(abs: number): void { this.stepListeners.forEach((l) => l(abs)); }
}
