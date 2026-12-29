/**
 * Mitschnitt des virtuellen Spatial-Ausgangs (TODO 5.1 „Verbraucher“, 5.3 Export):
 * alle Satelliten- und Sub-Kanäle, wie sie an die Lautsprecher gingen. Nur auf
 * Knopfdruck, nur im Arbeitsspeicher dieses Browsers bis zum Speichern als Datei.
 */
import { interleave24, type WavSpeaker } from '../../core/spatial/v2/multichannelWav';
import { VSO_BLOCK, type VirtualSpatialOutputConsumer } from '../../core/spatial/v2/virtualSpatialOutput';

/** 34 Kanäle × 24 Bit × 48 kHz sind rund 5 MB je Sekunde. */
export const SPATIAL_RECORD_MAX_S = 60;
/** Blöcke je Stück; hält die Zahl der Einzelteile klein. */
const CHUNK_BLOCKS = 64;

export interface SpatialRecorderSource { subscribeVirtualOutput(consumer: VirtualSpatialOutputConsumer): () => void }
export interface SpatialRecording { chunks: Uint8Array<ArrayBuffer>[]; speakers: WavSpeaker[]; sampleRate: number; seconds: number; missingBlocks: number }
export interface SpatialRecorderState { ready: boolean; recording: boolean; seconds: number; result: SpatialRecording | null }

export class SpatialRecorder {
  private state: SpatialRecorderState = { ready: false, recording: false, seconds: 0, result: null };
  private readonly listeners = new Set<() => void>();
  private source: SpatialRecorderSource | null = null;
  private sampleRate = 0;
  private off: (() => void) | null = null;
  private speakers: WavSpeaker[] = [];
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private buffer: Float32Array[] = [];
  private filled = 0;
  private frames = 0;
  private missing = 0;
  private expected = -1;

  getState = (): SpatialRecorderState => this.state;
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  private emit(patch: Partial<SpatialRecorderState>): void { this.state = { ...this.state, ...patch }; for (const l of this.listeners) l(); }

  attach(source: SpatialRecorderSource, sampleRate: number): void {
    this.detach();
    this.source = source; this.sampleRate = sampleRate;
    this.emit({ ready: true });
  }
  /** Monitor endet oder wird neu aufgebaut: das Aufgenommene bleibt erhalten. */
  detach(): void {
    this.stop();
    this.source = null;
    if (this.state.ready) this.emit({ ready: false });
  }
  start(speakers: WavSpeaker[]): void {
    if (!this.source || this.state.recording) return;
    this.speakers = speakers; this.chunks = []; this.filled = 0; this.frames = 0; this.missing = 0; this.expected = -1;
    this.buffer = speakers.map(() => new Float32Array(CHUNK_BLOCKS * VSO_BLOCK));
    this.off = this.source.subscribeVirtualOutput((b) => this.push(b.sequence, b.channels));
    this.emit({ recording: true, seconds: 0, result: null });
  }
  stop(): void {
    if (!this.state.recording) return;
    this.off?.(); this.off = null;
    this.flush();
    const seconds = this.frames / this.sampleRate;
    this.emit({ recording: false, seconds, result: this.frames ? { chunks: this.chunks, speakers: this.speakers,
      sampleRate: this.sampleRate, seconds, missingBlocks: this.missing } : null });
    this.chunks = []; this.buffer = [];
  }
  discard(): void { this.emit({ result: null, seconds: 0 }); }

  private push(sequence: number, channels: readonly Float32Array[]): void {
    if (channels.length !== this.buffer.length) { this.stop(); return; }
    // Verpasste Blöcke werden als Stille eingesetzt (Zeitachse bleibt) und gezählt.
    const gap = this.expected < 0 ? 0 : Math.max(0, sequence - this.expected);
    this.missing += gap;
    this.expected = sequence + 1;
    for (let g = 0; g < gap && this.state.recording; g++) this.append(null);
    if (this.state.recording) this.append(channels);
  }
  private append(channels: readonly Float32Array[] | null): void {
    const at = this.filled * VSO_BLOCK;
    this.buffer.forEach((b, c) => { if (channels) b.set(channels[c], at); else b.fill(0, at, at + VSO_BLOCK); });
    this.frames += VSO_BLOCK;
    if (++this.filled === CHUNK_BLOCKS) this.flush();
    if (this.frames >= SPATIAL_RECORD_MAX_S * this.sampleRate) { this.stop(); return; }
    const seconds = Math.floor(this.frames / this.sampleRate);
    if (seconds !== this.state.seconds) this.emit({ seconds });
  }
  private flush(): void {
    if (this.filled) this.chunks.push(interleave24(this.buffer, this.filled * VSO_BLOCK));
    this.filled = 0;
  }
}

/** Ein Mitschnitt je Browser. */
export const spatialRecorder = new SpatialRecorder();
