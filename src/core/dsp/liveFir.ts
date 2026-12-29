/**
 * Lange FIR-Faltung ohne Zusatzlatenz für feste Tonblöcke (AudioWorklet, 128 Samples)
 * ===================================================================================
 * Zwei Blockgrößen: die ersten 2048 Taps in Partitionen zu 128, der Rest in Partitionen zu 1024.
 * Ein großer Block beginnt erst 2048 Samples nach seinem Eingang zu wirken; diese Zeit reicht, um
 * seine Rechnung auf acht Tonblöcke zu verteilen. So bleibt die Last je Block klein und gleichmäßig.
 * `phase` versetzt mehrere Faltungen gegeneinander, damit ihre großen FFTs nicht zusammenfallen.
 */
import { Radix2Fft } from '../audio/partitionedConvolver';

export const LIVE_FIR_BLOCK = 128;
const RATIO = 8, BIG = LIVE_FIR_BLOCK * RATIO, TAIL_AT = 2 * BIG;
const ffts = new Map<number, Radix2Fft>();
const fftOf = (size: number): Radix2Fft => { let f = ffts.get(size); if (!f) ffts.set(size, f = new Radix2Fft(size)); return f; };

/** Overlap-Save mit Partitionen gleicher Größe; Spektren reeller Signale, darum nur die halbe Breite. */
class Stage {
  readonly partitions: number;
  private readonly fft: Radix2Fft;
  private readonly bins: number;
  private readonly hRe: Float32Array; private readonly hIm: Float32Array;
  private readonly xRe: Float32Array; private readonly xIm: Float32Array;
  private readonly re: Float64Array; private readonly im: Float64Array;
  private readonly accRe: Float64Array; private readonly accIm: Float64Array;
  readonly frame: Float64Array;
  readonly out: Float64Array;
  private slot = 0;

  constructor(readonly size: number, ir: Float32Array) {
    const n = size * 2, bins = size + 1, count = Math.ceil(ir.length / size);
    this.fft = fftOf(n); this.bins = bins; this.partitions = count;
    this.hRe = new Float32Array(count * bins); this.hIm = new Float32Array(count * bins);
    this.xRe = new Float32Array(count * bins); this.xIm = new Float32Array(count * bins);
    this.re = new Float64Array(n); this.im = new Float64Array(n);
    this.accRe = new Float64Array(n); this.accIm = new Float64Array(n);
    this.frame = new Float64Array(n); this.out = new Float64Array(size);
    for (let k = 0; k < count; k++) {
      this.re.fill(0); this.im.fill(0);
      this.re.set(ir.subarray(k * size, Math.min(ir.length, (k + 1) * size)));
      this.fft.forward(this.re, this.im);
      this.hRe.set(this.re.subarray(0, bins), k * bins); this.hIm.set(this.im.subarray(0, bins), k * bins);
    }
  }

  /** Vollen Eingangsblock (rechte Hälfte von `frame`) übernehmen. */
  forward(): void {
    const { re, im, frame, bins, size } = this;
    re.set(frame); im.fill(0);
    this.fft.forward(re, im);
    this.slot = (this.slot + 1) % this.partitions;
    const base = this.slot * bins;
    for (let i = 0; i < bins; i++) { this.xRe[base + i] = re[i]; this.xIm[base + i] = im[i]; }
    frame.copyWithin(0, size);
    this.accRe.fill(0); this.accIm.fill(0);
  }

  multiply(from: number, to: number): void {
    const { bins, xRe, xIm, hRe, hIm, accRe, accIm, partitions } = this;
    for (let k = from; k < to; k++) {
      const x = ((this.slot - k + partitions) % partitions) * bins, h = k * bins;
      for (let i = 0; i < bins; i++) {
        const ar = xRe[x + i], ai = xIm[x + i], br = hRe[h + i], bi = hIm[h + i];
        accRe[i] += ar * br - ai * bi; accIm[i] += ar * bi + ai * br;
      }
    }
  }

  inverse(): void {
    const { accRe, accIm, size, out } = this, n = size * 2;
    for (let i = 1; i < size; i++) { accRe[n - i] = accRe[i]; accIm[n - i] = -accIm[i]; }
    this.fft.inverse(accRe, accIm);
    for (let i = 0; i < size; i++) out[i] = accRe[size + i];
  }
}

export class LiveFir {
  private readonly head: Stage;
  private readonly tail: Stage | null;
  private readonly ready = new Float64Array(BIG);
  private step: number;

  constructor(ir: Float32Array, phase = 0) {
    this.head = new Stage(LIVE_FIR_BLOCK, ir.subarray(0, TAIL_AT));
    this.tail = ir.length > TAIL_AT ? new Stage(BIG, ir.subarray(TAIL_AT)) : null;
    this.step = phase % RATIO;
  }

  /** Genau `LIVE_FIR_BLOCK` Samples, an Ort und Stelle; allokationsfrei. */
  process(x: Float32Array): void {
    const { head, tail, step } = this, B = LIVE_FIR_BLOCK;
    for (let i = 0; i < B; i++) { const v = x[i]; head.frame[B + i] = v - v === 0 ? v : 0; }
    if (tail) {
      const at = BIG + step * B;
      for (let i = 0; i < B; i++) tail.frame[at + i] = head.frame[B + i];
    }
    head.forward(); head.multiply(0, head.partitions); head.inverse();
    if (!tail) { for (let i = 0; i < B; i++) x[i] = head.out[i]; return; }
    const from = step * B;
    for (let i = 0; i < B; i++) x[i] = head.out[i] + this.ready[from + i];
    // Schritte 0–5: Partitionen, 6: Rücktransformation, 7: Ergebnis übergeben und neuen Block aufnehmen.
    if (step < 6) tail.multiply(Math.floor((step * tail.partitions) / 6), Math.floor(((step + 1) * tail.partitions) / 6));
    else if (step === 6) tail.inverse();
    else { this.ready.set(tail.out); tail.forward(); }
    this.step = (step + 1) % RATIO;
  }
}
