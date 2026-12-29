/**
 * Filterbank für die Mastering- und Lautsprecher-Kette (IIR, minimalphasig, latenzfrei)
 * =====================================================================================
 * Bis zu `maxFilters` parametrische Filter in Reihe. Entwurf und Klemmen kommen aus
 * `shared/eqMath.ts` (dieselben Biquads wie eqMONK, Glocken im matched-Entwurf); dazu die
 * Linkwitz-Transformation. Gleiche Klasse in Backend-Main, Monitor, Export und am PA-Ausgang.
 *
 * Alle Wechsel gleiten: Frequenz, Gain und Güte wandern in 32er-Schritten zum Ziel, ein neuer
 * Filtertyp wird aus- und wieder eingeblendet. Flache Filter kosten keine Rechnung (bitgleich).
 * Allokationsfrei nach der Anlage.
 */
import { EQ_MAX_CASCADE, eqTypeUsesGain, isEqBandType, sanitizeEqSlope, type EqBandType } from '../../../shared/eqBands';
import { clampEqFreq, clampShelfSlope, isStableBiquad, writeBandStagesStable } from '../../../shared/eqMath';

export type FilterKind = EqBandType | 'linkwitz';
export interface FilterSpec {
  type: FilterKind;
  freq: number;
  gain: number;
  q: number;
  slope?: number;
  /** Nur `linkwitz`: `freq`/`q` = Lautsprecher (f0, Q0), `targetFreq`/`targetQ` = Zielabstimmung. */
  targetFreq?: number;
  targetQ?: number;
}

type Block = Float32Array | Float64Array;
const STEP = 32;
const GLIDE_SEC = 0.01;
/** Höchste Tiefenanhebung der Linkwitz-Transformation: (f0/fp)² ≤ 4² = +24 dB. */
const LINKWITZ_MAX_RATIO = 4;
const clamp = (v: number, min: number, max: number): number => (v < min ? min : v > max ? max : v);
const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** Biquad der Linkwitz-Transformation (geschlossene Box f0/Q0 → fp/Qp), bilinear, in `out`. */
export function writeLinkwitzTransform(f0: number, q0: number, fp: number, qp: number, sampleRate: number, out: { [i: number]: number }): void {
  const w0 = Math.tan((Math.PI * f0) / sampleRate), wp = Math.tan((Math.PI * fp) / sampleRate);
  const a0 = 1 + wp / qp + wp * wp;
  out[0] = (1 + w0 / q0 + w0 * w0) / a0;
  out[1] = (2 * (w0 * w0 - 1)) / a0;
  out[2] = (1 - w0 / q0 + w0 * w0) / a0;
  out[3] = (2 * (wp * wp - 1)) / a0;
  out[4] = (1 - wp / qp + wp * wp) / a0;
}

class Slot {
  /** Zielwerte. */
  type: FilterKind = 'peaking'; freq = 1000; gain = 0; q = 1; slope = 12; fp = 1000; qp = 0.707; on = false;
  /** Aktueller Stand. */
  curType: FilterKind = 'peaking'; curFreq = 1000; curGain = 0; curQ = 1; curSlope = 12; curFp = 1000; curQp = 0.707;
  wet = 0;
  stages = 0;
  dirty = true;
  readonly co = Array.from({ length: EQ_MAX_CASCADE }, () => new Float64Array(5));
  readonly z: Float64Array;
  constructor(channels: number) { this.z = new Float64Array(channels * EQ_MAX_CASCADE * 2); }
}

export class FilterBank {
  private readonly slots: Slot[];
  private readonly scratch = Array.from({ length: EQ_MAX_CASCADE }, () => new Float64Array(5));
  private rate = 0;
  private coef = 1;
  private wetStep = 1;

  constructor(sampleRate: number, readonly maxFilters: number, private readonly maxChannels = 2) {
    this.slots = Array.from({ length: maxFilters }, () => new Slot(maxChannels));
    this.setSampleRate(sampleRate);
  }

  setSampleRate(sampleRate: number): void {
    if (sampleRate === this.rate) return;
    this.rate = sampleRate;
    this.coef = 1 - Math.exp(-STEP / (sampleRate * GLIDE_SEC));
    this.wetStep = STEP / (sampleRate * GLIDE_SEC);
    for (const s of this.slots) { s.dirty = true; s.z.fill(0); }
  }

  /** Zielwerte setzen; `active` false = alle Filter gleiten auf neutral. */
  configure(specs: readonly FilterSpec[], active: boolean): void {
    for (let i = 0; i < this.maxFilters; i++) {
      const s = this.slots[i], spec = active ? specs[i] : undefined;
      if (!spec || (spec.type !== 'linkwitz' && !isEqBandType(spec.type))) { s.on = false; s.gain = 0; continue; }
      s.type = spec.type;
      s.freq = clamp(finite(spec.freq, 1000), 10, 20000);
      s.gain = clamp(finite(spec.gain, 0), -24, 24);
      s.q = clamp(finite(spec.q, Math.SQRT1_2), 0.1, 18);
      s.slope = sanitizeEqSlope(spec.slope);
      s.fp = clamp(finite(spec.targetFreq, s.freq), Math.max(10, s.freq / LINKWITZ_MAX_RATIO), 20000);
      s.qp = clamp(finite(spec.targetQ, Math.SQRT1_2), 0.3, 2);
      s.on = !(s.type !== 'linkwitz' && eqTypeUsesGain(s.type) && s.gain === 0);
    }
  }

  /** Kein Filter klingt oder gleitet: der Aufrufer darf überspringen. */
  idle(): boolean {
    for (const s of this.slots) if (s.on || s.wet > 0) return false;
    return true;
  }

  process(channels: readonly Block[], frames: number): void {
    const chans = Math.min(channels.length, this.maxChannels);
    for (const s of this.slots) {
      if (!s.on && s.wet === 0) continue;
      if (s.wet === 0) this.start(s);
      for (let start = 0; start < frames;) {
        const settled = this.settled(s);
        const end = settled ? frames : Math.min(frames, start + STEP), len = end - start;
        const wet0 = s.wet;
        if (!settled) this.advance(s);
        const wet1 = s.wet;
        if (s.dirty) this.design(s);
        for (let ch = 0; ch < chans; ch++) this.run(s, ch, channels[ch], start, len, wet0, wet1);
        start = end;
        if (s.wet === 0 && !s.on) break;
        if (s.wet === 0) this.start(s);
      }
    }
  }

  private start(s: Slot): void {
    s.z.fill(0);
    s.curType = s.type; s.curFreq = s.freq; s.curQ = s.q; s.curSlope = s.slope; s.curFp = s.fp; s.curQp = s.qp;
    // Gain-Filter starten flach und gleiten hoch; alle übrigen blenden über `wet` ein.
    if (s.type !== 'linkwitz' && eqTypeUsesGain(s.type)) { s.curGain = 0; s.wet = 1; } else s.curGain = s.gain;
    s.dirty = true;
  }

  private settled(s: Slot): boolean {
    return s.on && s.wet === 1 && s.curType === s.type && s.curSlope === s.slope && s.curFreq === s.freq
      && s.curGain === s.gain && s.curQ === s.q && s.curFp === s.fp && s.curQp === s.qp;
  }

  private advance(s: Slot): void {
    if (s.curType !== s.type || s.curSlope !== s.slope || !s.on) {
      // Typwechsel oder aus: alten Filter ausblenden; bei 0 übernimmt `start` den neuen.
      if (s.curType !== 'linkwitz' && eqTypeUsesGain(s.curType) && s.curGain !== 0) {
        s.curGain = this.glide(s.curGain, 0); s.dirty = true;
        if (s.curGain !== 0) return;
        s.wet = 0;
        return;
      }
      s.wet = Math.max(0, s.wet - this.wetStep);
      return;
    }
    s.wet = Math.min(1, s.wet + this.wetStep);
    s.curFreq = this.glideRatio(s.curFreq, s.freq);
    s.curQ = this.glideRatio(s.curQ, s.q);
    s.curFp = this.glideRatio(s.curFp, s.fp);
    s.curQp = this.glideRatio(s.curQp, s.qp);
    s.curGain = this.glide(s.curGain, s.gain);
    s.dirty = true;
  }

  private glide(v: number, target: number): number {
    const next = v + (target - v) * this.coef;
    return Math.abs(target - next) < 1e-3 ? target : next;
  }

  private glideRatio(v: number, target: number): number {
    const next = v * Math.pow(target / v, this.coef);
    return Math.abs(target / next - 1) < 1e-4 ? target : next;
  }

  private design(s: Slot): void {
    s.dirty = false;
    if (s.curType === 'linkwitz') {
      writeLinkwitzTransform(s.curFreq, s.curQ, s.curFp, s.curQp, this.rate, this.scratch[0]);
      if (!isStableBiquad(this.scratch[0])) return;
      s.co[0].set(this.scratch[0]); s.stages = 1;
      return;
    }
    const n = writeBandStagesStable(s.curType, clampEqFreq(s.curFreq, this.rate), s.curGain, clampShelfSlope(s.curType, s.curQ, s.curGain), s.curSlope, this.rate, s.co, this.scratch, true);
    if (n > 0) s.stages = n;
  }

  /** Transponierte Direktform II; Zustand Float64 je Stufe und Kanal. */
  private run(s: Slot, ch: number, buf: Block, start: number, len: number, wet0: number, wet1: number): void {
    const blend = wet0 !== 1 || wet1 !== 1, dw = (wet1 - wet0) / len, z = s.z;
    if (!blend) {
      for (let k = 0; k < s.stages; k++) {
        const c = s.co[k], b0 = c[0], b1 = c[1], b2 = c[2], a1 = c[3], a2 = c[4], o = (ch * EQ_MAX_CASCADE + k) * 2;
        let z1 = z[o], z2 = z[o + 1];
        for (let i = start, e = start + len; i < e; i++) {
          const x = buf[i], y = b0 * x + z1;
          z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y;
          buf[i] = y;
        }
        z[o] = clean(z1); z[o + 1] = clean(z2);
      }
      return;
    }
    for (let i = 0; i < len; i++) {
      const dry = buf[start + i];
      let y = dry;
      for (let k = 0; k < s.stages; k++) {
        const c = s.co[k], o = (ch * EQ_MAX_CASCADE + k) * 2, x = y;
        y = c[0] * x + z[o];
        z[o] = c[1] * x - c[3] * y + z[o + 1]; z[o + 1] = c[2] * x - c[4] * y;
      }
      buf[start + i] = dry + (y - dry) * (wet0 + dw * (i + 1));
    }
  }

  /** Filterinhalt leeren; Regler bleiben stehen. */
  clear(): void { for (const s of this.slots) s.z.fill(0); }

  reset(): void { for (const s of this.slots) { s.z.fill(0); s.wet = 0; s.curGain = 0; s.dirty = true; } }
}

/** Selbstheilung (NaN/Inf) und Denormal-Schutz des Filterzustands. */
function clean(v: number): number {
  return v > 1e-20 && v < 1e6 || v < -1e-20 && v > -1e6 ? v : 0;
}
