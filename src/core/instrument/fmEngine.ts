/**
 * audioMONASTRY · 6-Operatoren-FM (DX7-Bauart), eigene Rechnung
 * =============================================================
 * Eine Stimme `FmVoice` mit 6 Sinus-Operatoren, den 32 Verschaltungen aus
 * `dx7Algorithms.ts` und den Parametern in den Einheiten des DX7 (0..99 usw.),
 * damit SysEx-Klänge des Nutzers ohne Umdeutung laufen:
 *   - Raten/Level-Hüllkurven in dB (R1–R4/L1–L4, Halten auf L3, Loslassen → L4)
 *   - Ausgangspegel 0,75 dB je Schritt, Tastatur-Pegelkurven, Ratenskalierung
 *   - Anschlagstärke je Operator, Rückkopplung 0–7, Verstimmung, feste Frequenz
 *   - LFO (6 Formen, Verzögerung, Tonhöhe/Pegel) und Tonhöhen-Hüllkurve
 *
 * Kein Fremdcode; die Kennlinien sind eigene Näherungen an veröffentlichte
 * Messwerte. `render` ist allokationsfrei: Hüllkurven laufen je Teilblock
 * (höchstens 16 Samples) und werden linear geführt.
 */
import { DX7_ALGORITHMS, type Dx7Algorithm } from './dx7Algorithms';

type Quad = [number, number, number, number];

export interface Dx7OperatorParams {
  /** Hüllkurve: Raten R1..R4 und Level L1..L4 (0..99). */
  rates: Quad;
  levels: Quad;
  /** Tastatur-Pegelkurve: Bruchpunkt (0..99, 39 = C3), Tiefen (0..99), Kurven (0 −lin, 1 −exp, 2 +exp, 3 +lin). */
  breakpoint: number;
  leftDepth: number;
  rightDepth: number;
  leftCurve: number;
  rightCurve: number;
  /** Höhere Noten = kürzere Hüllkurve (0..7). */
  rateScaling: number;
  ampModSens: number;
  velocitySensitivity: number;
  /** Ausgangspegel 0..99. */
  level: number;
  /** Feste Frequenz statt Verhältnis zur Note. */
  fixed: boolean;
  coarse: number;
  fine: number;
  /** −7..7. */
  detune: number;
}

export interface Dx7Patch {
  name: string;
  /** 1..32. */
  algorithm: number;
  feedback: number;
  /** Phasen starten mit jeder Note bei 0. */
  oscSync: boolean;
  /** Halbtöne −24..24. */
  transpose: number;
  lfo: {
    speed: number;
    delay: number;
    pitchDepth: number;
    ampDepth: number;
    sync: boolean;
    /** 0 Dreieck, 1 Säge ab, 2 Säge auf, 3 Rechteck, 4 Sinus, 5 Zufall. */
    wave: number;
    pitchSens: number;
  };
  pitchEg: { rates: Quad; levels: Quad };
  /** Index 0 = Operator 1. */
  operators: Dx7OperatorParams[];
}

export const SINE_SIZE = 4096;
export const SINE = new Float32Array(SINE_SIZE + 1);
for (let i = 0; i <= SINE_SIZE; i++) SINE[i] = Math.sin((2 * Math.PI * i) / SINE_SIZE);

/** Sinus mit Phase in Umläufen (beliebiges Vorzeichen). */
export function sineCycles(phase: number): number {
  const x = phase * SINE_SIZE;
  const k = Math.floor(x);
  const i = k & (SINE_SIZE - 1);
  return SINE[i] + (SINE[i + 1] - SINE[i]) * (x - k);
}

const FLOOR_DB = -96;
/** dB (≤ 6) → linear, 1/16-dB-Raster mit linearer Zwischenlage; ≤ −96 dB = 0. */
const DB_STEPS = 16;
const DB_TABLE = new Float32Array(102 * DB_STEPS + 2);
for (let i = 1; i < DB_TABLE.length; i++) DB_TABLE[i] = 10 ** ((i / DB_STEPS + FLOOR_DB) / 20);
function dbToGain(db: number): number {
  const x = (db - FLOOR_DB) * DB_STEPS;
  if (!(x > 0)) return 0;
  if (x >= DB_TABLE.length - 2) return DB_TABLE[DB_TABLE.length - 2];
  const i = x | 0;
  return DB_TABLE[i] + (DB_TABLE[i + 1] - DB_TABLE[i]) * (x - i);
}

const clamp = (v: number, lo: number, hi: number): number => (v > lo ? (v < hi ? v : hi) : lo);

/** Pegelstufen unter 20 sind gestaucht, darüber 1 Stufe = 0,75 dB. */
const LOW_LEVELS = [0, 5, 9, 13, 17, 20, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 42, 43, 45, 46];
const levelSteps = (level: number): number => {
  const l = Math.round(clamp(level, 0, 99));
  return l < 20 ? LOW_LEVELS[l] : l + 28;
};

/** Pegel 0..99 in dB unter Vollpegel (99 = 0 dB, 0 = Stille). */
export function dx7LevelToDb(level: number): number {
  const steps = levelSteps(level);
  return steps <= 0 ? FLOOR_DB : (steps - 127) * 0.75;
}

/** Hüllkurven-Geschwindigkeit in dB/s (fallend) für eine Rate 0..99 plus Ratenskalierung. */
export function dx7RateToDbPerSecond(rate: number, extra = 0): number {
  const q = Math.min(63, Math.floor((clamp(rate, 0, 99) * 41) / 64) + extra);
  return 0.2819 * 2 ** Math.floor(q / 4) * (1 + 0.25 * (q % 4));
}

/** LFO-Tempo 0..99 in Hz (0,06 … 47). */
export function dx7LfoHz(speed: number): number {
  const s = clamp(speed, 0, 99);
  return s <= 62 ? 0.062 + s * 0.17 : 10.6 + (s - 62) * 1.0;
}

const PITCH_SENS = [0, 10, 20, 33, 55, 92, 153, 255].map((v) => v / 255);
const AMP_SENS = [0, 0.26, 0.43, 1];

function scalingSteps(note: number, op: Dx7OperatorParams): number {
  // Bruchpunkt 0 = A−1 (MIDI 21).
  const offset = Math.round(note) - (op.breakpoint + 21);
  if (offset === 0) return 0;
  const group = Math.abs(offset) / 3;
  const depth = offset > 0 ? op.rightDepth : op.leftDepth;
  const curve = offset > 0 ? op.rightCurve : op.leftCurve;
  const exp = curve === 1 || curve === 2;
  const amount = exp
    ? (Math.min(250, group < 9 ? group : 9 * 1.19 ** (group - 9)) * depth) / 99.6
    : group * depth * 0.0803;
  return curve >= 2 ? amount : -amount;
}

/** Verhältnis bzw. feste Frequenz eines Operators. */
export function dx7OperatorHz(op: Pick<Dx7OperatorParams, 'fixed' | 'coarse' | 'fine' | 'detune'>, noteHz: number): number {
  const cents = 2 ** ((op.detune * 1.5) / 1200);
  if (op.fixed) return 10 ** ((op.coarse & 3) + op.fine / 100) * cents;
  return noteHz * (op.coarse === 0 ? 0.5 : op.coarse) * (1 + op.fine / 100) * cents;
}

/** Vollausschlag eines Modulators in Umläufen (≈ 13 rad). */
const MOD_CYCLES = 2.087;

const midiToHz = (note: number): number => 440 * 2 ** ((note - 69) / 12);

/** Längster Teilblock eines `render`-Aufrufs. */
const MAX_BLOCK = 16;

export class FmVoice {
  active = false;
  private patch: Dx7Patch | null = null;
  private alg: Dx7Algorithm = DX7_ALGORITHMS[0];
  /** Bis zu 3 Modulatoren je Operator; 6 = Null-Platz. */
  private readonly src = new Int32Array(18);
  /** Ausgang je Operator über den Teilblock; Platz 6 bleibt Null. */
  private readonly opOut = new Float64Array(7 * MAX_BLOCK);
  private readonly sum = new Float64Array(MAX_BLOCK);
  private readonly phase = new Float64Array(6);
  private readonly hz = new Float64Array(6);
  private readonly fixed = new Uint8Array(6);
  /** Hüllkurve je Operator: aktueller Pegel (dB), Stufe, Ziel und Geschwindigkeit je Stufe. */
  private readonly envDb = new Float64Array(6);
  private readonly stage = new Int32Array(6);
  private readonly targetDb = new Float64Array(24);
  private readonly speedDb = new Float64Array(24);
  /** Fester Pegel je Operator (Ausgang + Tastatur + Anschlag). */
  private readonly baseDb = new Float64Array(6);
  private readonly ampSens = new Float64Array(6);
  private readonly gain = new Float64Array(6);
  private readonly inc = new Float64Array(6);
  private readonly step = new Float64Array(6);
  private fb1 = 0;
  private fb2 = 0;
  private fbGain = 0;
  private outGain = 1;
  private released = false;
  private lfoPhase = 0;
  private lfoHz = 0;
  private lfoRand = 0;
  private lfoDelayLeft = 0;
  private lfoFadeTotal = 1;
  private lfoSeed = 0x5eed;
  private pitchOct = 0;
  private pitchStage = 0;
  private readonly pitchTarget = new Float64Array(4);
  private readonly pitchSpeed = new Float64Array(4);
  private baseHz = 440;

  constructor(private readonly sampleRate: number) {}

  start(patch: Dx7Patch, note: number, velocity: number): void {
    this.patch = patch;
    const n = note + patch.transpose;
    this.baseHz = midiToHz(n);
    this.setAlgorithm(patch);
    const v = clamp(velocity, 0, 1);
    const velSteps = Math.max(-239, 15 + 50 * Math.log2(Math.max(v, 1 / 127))) / 16;
    const keyRate = Math.floor(clamp(n / 3 - 7, 0, 31));
    for (let i = 0; i < 6; i++) {
      const op = patch.operators[i];
      this.hz[i] = dx7OperatorHz(op, 1);
      this.fixed[i] = op.fixed ? 1 : 0;
      const steps = Math.min(127, levelSteps(op.level) + scalingSteps(n, op)) + op.velocitySensitivity * velSteps;
      this.baseDb[i] = op.level <= 0 ? -200 : Math.min(3, (steps - 127) * 0.75);
      this.ampSens[i] = AMP_SENS[op.ampModSens & 3];
      const extra = (op.rateScaling * keyRate) >> 3;
      for (let s = 0; s < 4; s++) {
        this.targetDb[i * 4 + s] = dx7LevelToDb(op.levels[s]);
        this.speedDb[i * 4 + s] = dx7RateToDbPerSecond(op.rates[s], extra);
      }
      // Wie eine neue Taste: die Hüllkurve startet beim Ruhepegel L4.
      this.envDb[i] = this.targetDb[i * 4 + 3];
      this.stage[i] = 0;
      this.gain[i] = 0;
      if (patch.oscSync) this.phase[i] = 0;
    }
    this.fb1 = 0; this.fb2 = 0;
    this.lfoHz = dx7LfoHz(patch.lfo.speed);
    if (patch.lfo.sync) this.lfoPhase = 0;
    const delay = (patch.lfo.delay / 99) ** 2 * 4;
    this.lfoDelayLeft = delay * this.sampleRate;
    this.lfoFadeTotal = Math.max(1, delay * 0.5 * this.sampleRate);
    for (let s = 0; s < 4; s++) {
      const x = (patch.pitchEg.levels[s] - 50) / 50;
      this.pitchTarget[s] = Math.sign(x) * Math.abs(x) ** 1.6 * 4;
      this.pitchSpeed[s] = 0.06 * 2 ** (patch.pitchEg.rates[s] / 11);
    }
    this.pitchOct = this.pitchTarget[3];
    this.pitchStage = 0;
    this.released = false;
    this.active = true;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    for (let i = 0; i < 6; i++) this.stage[i] = 3;
    this.pitchStage = 3;
  }

  stop(): void { this.active = false; }

  /** Neuer Klang bei klingender Note (Algorithmus/Rückkopplung sofort, Hüllkurven ab der nächsten Note). */
  private setAlgorithm(patch: Dx7Patch): void {
    const alg = DX7_ALGORITHMS[clamp(Math.round(patch.algorithm), 1, 32) - 1];
    this.alg = alg;
    for (let op = 0; op < 6; op++) {
      let n = 0;
      for (let from = 0; from < 6; from++) if (alg.modMask[op] & (1 << from)) this.src[op * 3 + n++] = from;
      while (n < 3) this.src[op * 3 + n++] = 6;
    }
    const fb = Math.round(clamp(patch.feedback, 0, 7));
    // Mittel aus zwei Vorwerten: Stufe 7 ≈ halber Umlauf.
    this.fbGain = fb === 0 ? 0 : 0.25 * 2 ** (fb - 7);
    this.outGain = 1 / Math.sqrt(alg.carrierCount);
  }

  /**
   * Schreibt die Stimme (mono) nach `out[from..to)`; höchstens 16 Samples je Aufruf.
   * `pitch` = Tonhöhenfaktor, `index` = Faktor für alle Modulatoren (Helligkeit).
   */
  render(out: Float32Array, from: number, to: number, pitch: number, index: number): void {
    const patch = this.patch;
    const n = to - from;
    if (!this.active || !patch || n <= 0) { for (let i = from; i < to; i++) out[i] = 0; return; }
    const dt = n / this.sampleRate;
    const lfo = this.nextLfo(n, dt);
    const pitchFactor = pitch * 2 ** (this.nextPitch(dt) + lfo * (patch.lfo.pitchDepth / 99) * PITCH_SENS[patch.lfo.pitchSens & 7]);
    const am = (1 - lfo) * 0.5 * (patch.lfo.ampDepth / 99) * 48;
    let audible = false;
    const carriers = this.alg.carrierMask;
    for (let i = 0; i < 6; i++) {
      this.advanceEnvelope(i, dt);
      const carrier = (carriers & (1 << i)) !== 0;
      let g = dbToGain(this.envDb[i] + this.baseDb[i] - am * this.ampSens[i]);
      if (!carrier) g *= index;
      // Attack/Decay läuft noch, der Ton klingt oder die Loslass-Stufe ist unterwegs.
      else if (g > 1e-5 || (this.stage[i] < 2 && this.baseDb[i] > -190)) audible = true;
      this.step[i] = (g - this.gain[i]) / n;
      this.inc[i] = (this.fixed[i] ? this.hz[i] : this.hz[i] * this.baseHz * pitchFactor) / this.sampleRate;
    }
    if (!audible) this.fadeOutDone();
    // Modulatoren haben immer die höhere Nummer: jeder Operator rechnet den ganzen Teilblock am Stück.
    // Nur eine Rückkopplung über mehrere Operatoren braucht deren Kette Sample für Sample.
    const from0 = this.alg.feedbackFrom, to0 = this.alg.feedbackTo;
    const chained = this.fbGain !== 0 && from0 !== to0;
    for (let i = 0; i < n; i++) this.sum[i] = 0;
    for (let op = 5; op >= 0; op--) {
      if (chained && op <= to0 && op >= from0) {
        if (op === to0) this.renderChain(n, from0, to0);
      } else this.renderOperator(op, n, 0, n, !chained && op === to0);
      if (carriers & (1 << op)) {
        const o = this.opOut, at = op * MAX_BLOCK, sum = this.sum;
        for (let i = 0; i < n; i++) sum[i] += o[at + i];
      }
    }
    const { sum, outGain } = this;
    for (let i = 0; i < n; i++) out[from + i] = sum[i] * outGain;
  }

  /** Ein Operator für die Samples `a..b` des Teilblocks (Länge `n`). */
  private renderOperator(op: number, n: number, a: number, b: number, feedback: boolean): void {
    const o = this.opOut, at = op * MAX_BLOCK, s = op * 3;
    const m0 = this.src[s] * MAX_BLOCK, m1 = this.src[s + 1] * MAX_BLOCK, m2 = this.src[s + 2] * MAX_BLOCK;
    const inc = this.inc[op], step = this.step[op];
    let ph = this.phase[op], g = this.gain[op];
    if (g === 0 && step === 0 && !feedback) {
      // Stummer Operator: nur die Phase läuft weiter.
      for (let i = a; i < b; i++) o[at + i] = 0;
      ph += inc * (b - a);
      this.phase[op] = ph - Math.floor(ph);
      return;
    }
    const fbGain = feedback ? this.fbGain : 0;
    let fb1 = this.fb1, fb2 = this.fb2;
    for (let i = a; i < b; i++) {
      ph += inc;
      ph -= Math.floor(ph);
      let m = (o[m0 + i] + o[m1 + i] + o[m2 + i]) * MOD_CYCLES;
      if (feedback) m += (fb1 + fb2) * fbGain;
      const x = (ph + m) * SINE_SIZE;
      const k = Math.floor(x);
      const t = k & (SINE_SIZE - 1);
      g += step;
      const y = (SINE[t] + (SINE[t + 1] - SINE[t]) * (x - k)) * g;
      o[at + i] = y;
      if (feedback) { fb2 = fb1; fb1 = y; }
    }
    this.phase[op] = ph;
    this.gain[op] = g;
    if (feedback) { this.fb1 = fb1; this.fb2 = fb2; }
  }

  /** Kette `to..from` mit gemeinsamer Rückkopplung vom letzten auf den ersten Operator. */
  private renderChain(n: number, from: number, to: number): void {
    const { src, phase, gain, step, inc, opOut: o, fbGain } = this;
    let fb1 = this.fb1, fb2 = this.fb2;
    for (let i = 0; i < n; i++) {
      for (let op = to; op >= from; op--) {
        const s = op * 3;
        let m = (o[src[s] * MAX_BLOCK + i] + o[src[s + 1] * MAX_BLOCK + i] + o[src[s + 2] * MAX_BLOCK + i]) * MOD_CYCLES;
        if (op === to) m += (fb1 + fb2) * fbGain;
        let ph = phase[op] + inc[op];
        ph -= Math.floor(ph);
        phase[op] = ph;
        const x = (ph + m) * SINE_SIZE;
        const k = Math.floor(x);
        const t = k & (SINE_SIZE - 1);
        const g = gain[op] + step[op];
        gain[op] = g;
        o[op * MAX_BLOCK + i] = (SINE[t] + (SINE[t + 1] - SINE[t]) * (x - k)) * g;
      }
      fb2 = fb1;
      fb1 = o[from * MAX_BLOCK + i];
    }
    this.fb1 = fb1; this.fb2 = fb2;
  }

  private fadeOutDone(): void {
    for (let i = 0; i < 6; i++) if ((this.alg.carrierMask & (1 << i)) && this.gain[i] > 1e-4) return;
    this.active = false;
  }

  private advanceEnvelope(i: number, dt: number): void {
    const stage = this.stage[i];
    let db = this.envDb[i];
    if (stage >= 4) {
      // Endpegel L4 über Null hielte die Note ewig: nach dem Loslassen weiter ausklingen lassen.
      this.envDb[i] = Math.max(-200, db - 24 * dt);
      return;
    }
    const at = i * 4 + stage;
    const target = this.targetDb[at];
    const speed = this.speedDb[at] * dt;
    if (db < target) {
      if (db < -56) db = -56;
      db += speed * (17 - (db - FLOOR_DB) / 6);
      if (db >= target) { db = target; this.reached(i); }
    } else {
      db -= speed;
      if (db <= target) { db = target; this.reached(i); }
    }
    this.envDb[i] = db;
  }

  private reached(i: number): void {
    const stage = this.stage[i];
    // Auf L3 halten, bis die Taste losgelassen wird.
    if (stage < 2 || stage === 3) this.stage[i] = stage + 1;
  }

  private nextPitch(dt: number): number {
    const s = this.pitchStage;
    const target = this.pitchTarget[s];
    const d = this.pitchSpeed[s] * dt;
    if (Math.abs(target - this.pitchOct) <= d) {
      this.pitchOct = target;
      if (s < 2) this.pitchStage = s + 1;
    } else this.pitchOct += target > this.pitchOct ? d : -d;
    return this.pitchOct;
  }

  /** LFO −1..1 mit Verzögerung und Einblendung. */
  private nextLfo(n: number, dt: number): number {
    const before = this.lfoPhase;
    this.lfoPhase += this.lfoHz * dt;
    this.lfoPhase -= Math.floor(this.lfoPhase);
    if (this.lfoPhase < before) {
      this.lfoSeed = (Math.imul(this.lfoSeed, 1664525) + 1013904223) | 0;
      this.lfoRand = this.lfoSeed / 2147483648;
    }
    let depth = 1;
    if (this.lfoDelayLeft > 0) {
      this.lfoDelayLeft -= n;
      depth = clamp(1 - this.lfoDelayLeft / this.lfoFadeTotal, 0, 1);
    }
    const p = this.lfoPhase;
    let v: number;
    switch (this.patch!.lfo.wave) {
      case 1: v = 1 - 2 * p; break;
      case 2: v = 2 * p - 1; break;
      case 3: v = p < 0.5 ? 1 : -1; break;
      case 4: v = sineCycles(p); break;
      case 5: v = this.lfoRand; break;
      default: v = p < 0.5 ? 4 * p - 1 : 3 - 4 * p;
    }
    return v * depth;
  }
}

export interface FmRenderOptions {
  sampleRate: number;
  note: number;
  velocity: number;
  durationSeconds: number;
  /** Taste nach so vielen Sekunden loslassen (Vorgabe: gar nicht). */
  releaseAfter?: number;
}

/** Eine Note am Stück rechnen (Messungen, Vorschau). */
export function renderFmPatch(patch: Dx7Patch, opts: FmRenderOptions): Float32Array {
  const voice = new FmVoice(opts.sampleRate);
  const out = new Float32Array(Math.max(1, Math.round(opts.durationSeconds * opts.sampleRate)));
  const off = opts.releaseAfter === undefined ? Infinity : opts.releaseAfter * opts.sampleRate;
  voice.start(patch, opts.note, opts.velocity);
  for (let i = 0; i < out.length; i += 16) {
    if (i >= off) voice.release();
    voice.render(out, i, Math.min(out.length, i + 16), 1, 1);
  }
  return out;
}
