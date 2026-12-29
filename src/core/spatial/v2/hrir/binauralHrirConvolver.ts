/**
 * spatialMONK · Binaural-Monitor „virtuelle Lautsprecher“ (TODO 5.2).
 *
 * N (12/16/24/32) Satellitenkanäle → Stereo: jeder Kanal wird mit der HRIR
 * seiner Lautsprecherrichtung (relativ zur Hörerposition, minus Kopf-Yaw)
 * gefaltet und je Ohr summiert. Gleichmäßig partitionierte Overlap-Save-FFT-
 * Faltung (UPOLS): FFT-Größe 2·B, P = ⌈taps/B⌉ Partitionen, Frequenz-Delay-Line.
 * Zwei reelle Kanäle teilen sich eine komplexe FFT; beide Ohren eine IFFT.
 *
 * Richtungswechsel (Plan, Yaw) sind klickfrei: neue Kerne werden im
 * Steuerpfad (`setDirections`, nie in `process`) in einen vorbelegten
 * Wartesatz gerechnet; `process` tauscht ihn ein und blendet linear vom alten
 * zum neuen Kernsatz über (beide laufen auf derselben Eingangshistorie).
 *
 * Alle Puffer entstehen im Konstruktor; `process` allokiert nicht.
 */
import { hrirForAzimuthInto, loadKemarHrirSet, type HrirSet } from './hrirSet';

const VALID_CHANNELS = [12, 16, 24, 32];

/** Iterative Radix-2-FFT, vorberechnete Twiddles, in place, ohne Allokation. */
export class ComplexFft {
  readonly size: number;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;
  private readonly rev: Uint32Array;
  constructor(size: number) {
    if (!Number.isSafeInteger(size) || size < 2 || (size & (size - 1)) !== 0) throw new RangeError('FFT size must be a power of two');
    this.size = size;
    this.cos = new Float64Array(size / 2); this.sin = new Float64Array(size / 2);
    for (let i = 0; i < size / 2; i++) { this.cos[i] = Math.cos(2 * Math.PI * i / size); this.sin[i] = Math.sin(2 * Math.PI * i / size); }
    this.rev = new Uint32Array(size);
    const bits = Math.log2(size);
    for (let i = 0; i < size; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); this.rev[i] = r; }
  }
  /** inverse=true: ohne 1/N-Skalierung. */
  transform(re: Float64Array, im: Float64Array, inverse = false): void {
    const n = this.size, rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    const sign = inverse ? 1 : -1;
    // Die ersten beiden Stufen brauchen keine Multiplikation (Drehfaktoren ±1, ±i).
    let first = 2;
    if (n >= 4) {
      first = 8;
      for (let i = 0; i < n; i += 4) {
        const ar = re[i] + re[i + 1], ai = im[i] + im[i + 1], br = re[i] - re[i + 1], bi = im[i] - im[i + 1];
        const cr = re[i + 2] + re[i + 3], ci = im[i + 2] + im[i + 3], dr = re[i + 2] - re[i + 3], di = im[i + 2] - im[i + 3];
        re[i] = ar + cr; im[i] = ai + ci; re[i + 2] = ar - cr; im[i + 2] = ai - ci;
        re[i + 1] = br - sign * di; im[i + 1] = bi + sign * dr; re[i + 3] = br + sign * di; im[i + 3] = bi - sign * dr;
      }
    }
    for (let len = first; len <= n; len <<= 1) {
      const half = len >> 1, step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < half; k++) {
          const wr = this.cos[k * step], wi = sign * this.sin[k * step];
          const a = i + k, b = a + half;
          const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }
}

/** Nur exakte Nullen; endet beim ersten Ton. */
function isSilent(x: Float32Array): boolean {
  for (let n = 0; n < x.length; n++) if (x[n] !== 0) return false;
  return true;
}

/** Kernsatz: [kanal][partition][ohr] Halbspektren (B+1 Bins), re/im getrennt. */
interface KernelSet { re: Float64Array; im: Float64Array }

export interface BinauralConvolverOptions {
  /** Überblendzeit bei Richtungswechsel (ms), Standard 20. */
  crossfadeMs?: number;
  /** Fester HRIR-Satz (Tests); sonst KEMAR für die Rate. */
  hrirSet?: HrirSet;
}

export class BinauralHrirConvolver {
  readonly channels: number;
  readonly blockSize: number;
  readonly sampleRate: number;
  readonly taps: number;
  readonly partitions: number;
  /** Latenz der Faltung selbst: 0 Samples (Overlap-Save, Kern ab Index 0). */
  readonly latencySamples = 0;
  private readonly set: HrirSet;
  private readonly fft: ComplexFft;
  private readonly bins: number;
  private readonly fftRe: Float64Array;
  private readonly fftIm: Float64Array;
  /** Vorheriger Eingangsblock je Kanal (Overlap-Save). */
  private readonly prev: Float32Array[];
  /** FDL: [kanal][slot] Halbspektren. */
  private readonly fdlRe: Float64Array;
  private readonly fdlIm: Float64Array;
  private fdlHead = 0;
  /** Blöcke in Folge ohne Ton je Kanalpaar: ist die ganze Historie still, entfällt die Rechnung. */
  private readonly quiet: Int32Array;
  private active: KernelSet;
  private fading: KernelSet;
  private pending: KernelSet;
  private pendingReady = false;
  private fadePos = 0;
  private readonly fadeLen: number;
  private readonly accA: Float64Array[];
  private readonly accB: Float64Array[];
  private readonly outA: Float32Array[];
  private readonly outB: Float32Array[];
  private readonly scratchL: Float32Array;
  private readonly scratchR: Float32Array;
  readonly output: [Float32Array, Float32Array];
  private readonly azimuths: Float64Array;
  private readonly gains: Float64Array;

  constructor(channels: number, sampleRate: number, blockSize = 128, options: BinauralConvolverOptions = {}) {
    if (!VALID_CHANNELS.includes(channels)) throw new RangeError('Invalid speaker count');
    if (!Number.isSafeInteger(blockSize) || blockSize < 32 || blockSize > 4096 || (blockSize & (blockSize - 1)) !== 0)
      throw new RangeError('Block size must be a power of two (32..4096)');
    this.set = options.hrirSet ?? loadKemarHrirSet(sampleRate);
    this.channels = channels; this.blockSize = blockSize; this.sampleRate = sampleRate;
    this.taps = this.set.taps;
    this.partitions = Math.ceil(this.taps / blockSize);
    this.fft = new ComplexFft(2 * blockSize);
    this.bins = blockSize + 1;
    this.fftRe = new Float64Array(2 * blockSize); this.fftIm = new Float64Array(2 * blockSize);
    this.prev = Array.from({ length: channels }, () => new Float32Array(blockSize));
    this.quiet = new Int32Array(channels / 2);
    const fdlLen = channels * this.partitions * this.bins;
    this.fdlRe = new Float64Array(fdlLen); this.fdlIm = new Float64Array(fdlLen);
    const kLen = channels * this.partitions * 2 * this.bins;
    const mk = (): KernelSet => ({ re: new Float64Array(kLen), im: new Float64Array(kLen) });
    this.active = mk(); this.fading = mk(); this.pending = mk();
    this.fadeLen = Math.max(1, Math.round(sampleRate * (options.crossfadeMs ?? 20) / 1000));
    this.accA = [new Float64Array(2 * this.bins), new Float64Array(2 * this.bins)]; // [re|im] je Ohr
    this.accB = [new Float64Array(2 * this.bins), new Float64Array(2 * this.bins)];
    this.outA = [new Float32Array(blockSize), new Float32Array(blockSize)];
    this.outB = [new Float32Array(blockSize), new Float32Array(blockSize)];
    this.scratchL = new Float32Array(this.partitions * blockSize);
    this.scratchR = new Float32Array(this.partitions * blockSize);
    this.output = [new Float32Array(blockSize), new Float32Array(blockSize)];
    this.azimuths = new Float64Array(channels);
    this.gains = new Float64Array(channels);
  }

  /** Aktueller Kernsatz ist der zuletzt angeforderte (kein Wechsel ausstehend/laufend). */
  get settled(): boolean { return !this.pendingReady && this.fadePos === 0; }

  /**
   * Richtungen (Grad, kopfbezogen, 0 vorn, +rechts) und Kanalpegel setzen.
   * Steuerpfad: rechnet neue Kerne in den Wartesatz. `immediate` (nur beim
   * ersten Konfigurieren/nach reset) setzt ohne Überblendung.
   */
  setDirections(azimuthsDeg: ArrayLike<number>, gains: ArrayLike<number>, immediate = false): void {
    if (azimuthsDeg.length !== this.channels || gains.length !== this.channels) throw new RangeError('Direction count mismatch');
    for (let c = 0; c < this.channels; c++) {
      if (!Number.isFinite(azimuthsDeg[c]) || !Number.isFinite(gains[c])) throw new RangeError('Non-finite direction');
    }
    const B = this.blockSize, bins = this.bins, P = this.partitions;
    const target = this.pending;
    for (let c = 0; c < this.channels; c++) {
      this.azimuths[c] = azimuthsDeg[c]; this.gains[c] = gains[c];
      hrirForAzimuthInto(this.set, azimuthsDeg[c], this.scratchL, this.scratchR);
      for (let p = 0; p < P; p++) {
        // L im Real-, R im Imaginärteil: eine FFT für beide Ohren.
        this.fftRe.fill(0); this.fftIm.fill(0);
        for (let n = 0; n < B; n++) { this.fftRe[n] = this.scratchL[p * B + n] * gains[c]; this.fftIm[n] = this.scratchR[p * B + n] * gains[c]; }
        this.fft.transform(this.fftRe, this.fftIm);
        const N = 2 * B;
        for (let k = 0; k < bins; k++) {
          const zr = this.fftRe[k], zi = this.fftIm[k], mr = this.fftRe[(N - k) % N], mi = -this.fftIm[(N - k) % N];
          const base = ((c * P + p) * 2) * bins + k;
          target.re[base] = (zr + mr) / 2; target.im[base] = (zi + mi) / 2;              // L
          target.re[base + bins] = (zi - mi) / 2; target.im[base + bins] = -(zr - mr) / 2; // R = (Z - conj)/(2i)
        }
      }
    }
    if (immediate) {
      const t = this.active; this.active = this.pending; this.pending = t;
      this.pendingReady = false; this.fadePos = 0;
    } else this.pendingReady = true;
  }

  /** Zuletzt gesetzte Richtungen (Kopie für Tests/Diagnose). */
  get directions(): number[] { return Array.from(this.azimuths); }

  private accumulate(set: KernelSet, acc: Float64Array[]): void {
    const bins = this.bins, P = this.partitions;
    const accL = acc[0], accR = acc[1];
    accL.fill(0); accR.fill(0);
    for (let c = 0; c < this.channels; c++) {
      if (this.quiet[c >> 1] > P) continue;
      for (let p = 0; p < P; p++) {
        const slot = (this.fdlHead - p + P) % P;
        const x = (c * P + slot) * bins;
        const kL = ((c * P + p) * 2) * bins, kR = kL + bins;
        for (let k = 0; k < bins; k++) {
          const xr = this.fdlRe[x + k], xi = this.fdlIm[x + k];
          let hr = set.re[kL + k], hi = set.im[kL + k];
          accL[k] += xr * hr - xi * hi; accL[bins + k] += xr * hi + xi * hr;
          hr = set.re[kR + k]; hi = set.im[kR + k];
          accR[k] += xr * hr - xi * hi; accR[bins + k] += xr * hi + xi * hr;
        }
      }
    }
  }

  private inverse(acc: Float64Array[], out: Float32Array[]): void {
    const B = this.blockSize, N = 2 * B, bins = this.bins, re = this.fftRe, im = this.fftIm;
    const L = acc[0], R = acc[1];
    // Z = Y_L + i·Y_R (beide reell im Zeitbereich) → Re = links, Im = rechts.
    for (let k = 0; k < bins; k++) { re[k] = L[k] - R[bins + k]; im[k] = L[bins + k] + R[k]; }
    for (let k = bins; k < N; k++) { const m = N - k; re[k] = L[m] + R[bins + m]; im[k] = -L[bins + m] + R[m]; }
    this.fft.transform(re, im, true);
    const o0 = out[0], o1 = out[1];
    for (let n = 0; n < B; n++) { o0[n] = re[B + n] / N; o1[n] = im[B + n] / N; }
  }

  /** Ein Block: `input[c]` Länge B je Kanal. Gibt wiederverwendete Ausgabepuffer zurück. */
  process(input: readonly Float32Array[]): readonly [Float32Array, Float32Array] {
    const B = this.blockSize, bins = this.bins, P = this.partitions, N = 2 * B;
    if (input.length !== this.channels) throw new RangeError('Invalid PCM block shape');
    if (this.pendingReady && this.fadePos === 0) {
      const t = this.fading; this.fading = this.active; this.active = this.pending; this.pending = t;
      this.pendingReady = false; this.fadePos = 1;
    }
    this.fdlHead = (this.fdlHead + 1) % P;
    for (let c = 0; c < this.channels; c += 2) {
      const a = input[c], b = input[c + 1], pa = this.prev[c], pb = this.prev[c + 1];
      if (a.length !== B || b.length !== B) throw new RangeError('Invalid PCM block shape');
      const silent = isSilent(a) && isSilent(b);
      // Vorgängerblock und alle P Spektren sind dann schon null.
      if (silent && this.quiet[c >> 1] > P) continue;
      this.quiet[c >> 1] = silent ? this.quiet[c >> 1] + 1 : 0;
      const re = this.fftRe, im = this.fftIm;
      for (let n = 0; n < B; n++) {
        re[n] = pa[n]; im[n] = pb[n];
        const xa = a[n], xb = b[n];
        const va = Number.isFinite(xa) ? xa : 0, vb = Number.isFinite(xb) ? xb : 0;
        re[B + n] = va; im[B + n] = vb; pa[n] = va; pb[n] = vb;
      }
      this.fft.transform(re, im);
      const xa = (c * P + this.fdlHead) * bins, xb = ((c + 1) * P + this.fdlHead) * bins;
      for (let k = 0; k < bins; k++) {
        const zr = re[k], zi = im[k], mr = re[(N - k) % N], mi = -im[(N - k) % N];
        this.fdlRe[xa + k] = (zr + mr) / 2; this.fdlIm[xa + k] = (zi + mi) / 2;
        this.fdlRe[xb + k] = (zi - mi) / 2; this.fdlIm[xb + k] = -(zr - mr) / 2;
      }
    }
    this.accumulate(this.active, this.accA);
    this.inverse(this.accA, this.outA);
    const [l, r] = this.output;
    if (this.fadePos > 0) {
      this.accumulate(this.fading, this.accB);
      this.inverse(this.accB, this.outB);
      for (let n = 0; n < B; n++) {
        const w = Math.min(1, (this.fadePos + n) / this.fadeLen);
        l[n] = this.outB[0][n] + (this.outA[0][n] - this.outB[0][n]) * w;
        r[n] = this.outB[1][n] + (this.outA[1][n] - this.outB[1][n]) * w;
      }
      this.fadePos += B;
      if (this.fadePos > this.fadeLen) this.fadePos = 0;
    } else { l.set(this.outA[0]); r.set(this.outA[1]); }
    return this.output;
  }

  /** Eingangshistorie löschen (Steuerpfad, z. B. beim Einschalten). */
  reset(): void {
    for (const p of this.prev) p.fill(0);
    this.fdlRe.fill(0); this.fdlIm.fill(0); this.quiet.fill(0);
    this.output[0].fill(0); this.output[1].fill(0);
    if (this.pendingReady) {
      const t = this.active; this.active = this.pending; this.pending = t; this.pendingReady = false;
    }
    this.fadePos = 0;
  }
}

/**
 * Stereo-Spitzenbegrenzer ohne Vorschau: sofortiger Angriff (|Ausgang| ≤
 * Schwelle garantiert, gemeinsamer Faktor beider Ohren ⇒ Bild bleibt),
 * exponentielle Rückstellung. NaN/∞ ⇒ 0.
 */
export class StereoPeakLimiter {
  private gain = 1;
  private readonly release: number;
  constructor(sampleRate: number, readonly threshold = 0.891, releaseMs = 120) {
    if (!(threshold > 0 && threshold <= 1)) throw new RangeError('Invalid limiter threshold');
    this.release = 1 - Math.exp(-1 / (sampleRate * releaseMs / 1000));
  }
  get gainReduction(): number { return this.gain; }
  process(l: Float32Array, r: Float32Array, frames = l.length): void {
    let g = this.gain;
    const thr = this.threshold;
    for (let n = 0; n < frames; n++) {
      let a = l[n], b = r[n];
      if (!Number.isFinite(a)) a = 0;
      if (!Number.isFinite(b)) b = 0;
      const peak = Math.max(Math.abs(a), Math.abs(b));
      g += (1 - g) * this.release;
      if (peak * g > thr) g = thr / peak;
      // Float32-Rundung: Ausgang garantiert ≤ Schwelle.
      l[n] = Math.max(-thr, Math.min(thr, a * g)); r[n] = Math.max(-thr, Math.min(thr, b * g));
    }
    this.gain = g;
  }
  reset(): void { this.gain = 1; }
}
