/**
 * recordMONK · frame-genaue Takes aus dem Capture-Tap (TODO I2/J2)
 * ================================================================
 * Statt `MediaRecorder` (Startframe nur als `currentTime` im Main-Thread
 * geschätzt, Opus-Vorlauf) liest der Recorder den vorhandenen Capture-Ring
 * am hörbaren V2-Ausgang. Jeder Ring-Frame trägt über den Kontext-Versatz
 * (`captureContextOffset`) seinen exakten AudioContext-Frame; der erste Frame
 * des Takes ist damit gemessen, nicht geschätzt.
 *
 * Der Main-Thread leert den Ring periodisch (≤ 1 s Takt bei 60 s Ring), der
 * Audio-Thread schreibt unverändert allokationsfrei. Das PCM bleibt bitgleich
 * (Float32, kein Encoder) und geht wie jeder Take auf den Server.
 *
 * PDC: Count-in-Eins und Punch-Grenzen sind HÖRBARE Frames (gefeuerter Frame
 * + Mastering-Lookahead). Der Tap hängt hinter der Master-Kette, sieht also
 * dieselbe Verzögerung – die Eins liegt im Take genau beim gemeldeten Frame,
 * ohne weitere Korrektur (`takeWindow`).
 */
import type { CaptureRange } from './captureRing';

export interface FrameTakeSource {
  readonly sampleRate: number;
  totalFrames(): number;
  contextOffset(): number | null;
  readSince(fromTotal: number): CaptureRange;
}

export interface FrameTake {
  channels: [Float32Array, Float32Array];
  sampleRate: number;
  /** AudioContext-Frame des ersten Take-Samples (gemessen). */
  startFrame: number;
  frames: number;
  /** Frames, die beim Leeren schon überschrieben waren (0 = lückenlos). */
  lost: number;
  /** Höchstlänge erreicht; danach nichts mehr angehängt. */
  truncated: boolean;
}

/** Leert den Ring periodisch in Blöcke; `finish()` setzt den Take zusammen. */
export class FrameTakeRecorder {
  private readonly left: Float32Array[] = [];
  private readonly right: Float32Array[] = [];
  private startTotal = -1;
  private nextTotal = -1;
  private collected = 0;
  private lost = 0;
  private truncated = false;
  private readonly maxFrames: number;

  constructor(private readonly src: FrameTakeSource, maxSeconds = 30 * 60) {
    this.maxFrames = Math.max(1, Math.floor(maxSeconds * src.sampleRate));
  }

  /** Startet beim aktuellen Zähler; false, solange kein Kontext-Frame bekannt ist. */
  start(): boolean {
    if (this.src.contextOffset() === null) return false;
    this.startTotal = this.nextTotal = this.src.totalFrames();
    return true;
  }

  get running(): boolean { return this.startTotal >= 0; }

  /** Kontext-Frame des ersten Take-Samples (null vor `start`). */
  get startFrame(): number | null {
    const off = this.src.contextOffset();
    return this.startTotal >= 0 && off !== null ? off + this.startTotal : null;
  }

  /** Neue Frames abholen (Main-Thread, Intervall < Ringlänge − Schutzabstand). */
  poll(): void {
    if (this.startTotal < 0 || this.truncated) return;
    const r = this.src.readSince(this.nextTotal);
    this.lost += r.lost;
    this.nextTotal = r.toTotal;
    let l = r.left;
    let rr = r.right;
    if (r.lost > 0) {
      // Lücke als Stille einfügen: Zeitachse bleibt frame-genau.
      l = concat([new Float32Array(r.lost), l]);
      rr = concat([new Float32Array(r.lost), rr]);
    }
    const room = this.maxFrames - this.collected;
    if (l.length > room) { l = l.subarray(0, room); rr = rr.subarray(0, room); this.truncated = true; }
    if (l.length === 0) return;
    this.left.push(l);
    this.right.push(rr);
    this.collected += l.length;
  }

  /** Letztes Leeren und zusammensetzen; null ohne Start/Daten. */
  finish(): FrameTake | null {
    this.poll();
    const startFrame = this.startFrame;
    this.startTotal = -1;
    if (startFrame === null || this.collected === 0) return null;
    return {
      channels: [concat(this.left), concat(this.right)],
      sampleRate: this.src.sampleRate,
      startFrame,
      frames: this.collected,
      lost: this.lost,
      truncated: this.truncated,
    };
  }
}

function concat(parts: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/**
 * Fenster [from, to) in Take-Frames. `fromFrame`/`toFrame` sind hörbare
 * Kontext-Frames (Count-in-Eins, Punch-in/-out), `takeStartFrame` der
 * gemessene erste Take-Frame. `toFrame = null` → bis zum Ende.
 */
export function takeWindow(opts: {
  takeStartFrame: number;
  fromFrame: number;
  toFrame: number | null;
  contextRate: number;
  takeRate?: number;
}): { start: number; end: number | null } | null {
  const { takeStartFrame, fromFrame, toFrame, contextRate } = opts;
  const takeRate = opts.takeRate ?? contextRate;
  if (![takeStartFrame, fromFrame, contextRate, takeRate].every(Number.isFinite)) return null;
  if (contextRate <= 0 || takeRate <= 0) return null;
  if (toFrame !== null && !(Number.isFinite(toFrame) && toFrame > fromFrame)) return null;
  // Liegt `fromFrame` vor dem Take, beginnt das Fenster beim Take – das Ende bleibt absolut.
  const from = Math.max(fromFrame, takeStartFrame);
  const start = Math.round(((from - takeStartFrame) * takeRate) / contextRate);
  if (toFrame === null) return { start, end: null };
  return { start, end: start + Math.max(0, Math.round(((toFrame - from) * takeRate) / contextRate)) };
}
