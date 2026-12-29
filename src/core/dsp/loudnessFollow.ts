/**
 * masterMONK „Lautheit angleichen“ – EINE Rechnung für Backend-Main, Monitor und Bounce
 * ====================================================================================
 * Messung: K-bewertet in 100-ms-Hops, Momentary = 4 Hops, Short-term = 30 Hops,
 * Integrated mit Gating (BS.1770-4 / EBU R128). Regelung: Gain folgt `Ziel − Short-term`,
 * höchstens ±12 dB, in dB gerampt mit 2 dB/s; Stille (< −70 LUFS) hält den Wert.
 *
 * - Backend-Main (`server/backendMainProcessors.ts`) misst und regelt; das ist die Wahrheit.
 *   Gemessen wird hinter dem Haupt-EQ, aber VOR Master-Gain und Pult-Fader: sonst würde die
 *   Regelung jede Fahrt am Master-Fader wieder ausgleichen.
 * - Der Browser-Monitor misst nicht selbst (er hört nicht immer alle Quellen des Main), sondern
 *   fährt den vom Backend gemeldeten Wert mit derselben Rampe nach.
 * - Der Bounce (`MasterPluginAdapter`) nutzt dieselbe Klasse an seinem Eingang.
 *
 * Reiner Gain ohne Verzögerung; aus = keine Rechnung im Audioweg (bitgleich). Allokationsfrei.
 */
import { KWeightingFilter } from './kWeighting';
import { masterRackParameters } from './masterTone';

/** 100-ms-Hops, Momentary = 4 Hops, Short-term = 30 Hops. */
const HOP_SEC = 0.1;
const MOMENTARY_HOPS = 4;
const SHORT_TERM_HOPS = 30;
/** Integrated-Gating-Histogramm: 0,1-LU-Klassen von −70 bis +10 LUFS. */
const HIST_MIN_LUFS = -70;
const HIST_BINS = 800;
const MAKEUP_LIMIT_DB = 12;
const MAKEUP_SLEW_DB_PER_SEC = 2;
const TARGET_MIN_LUFS = -30;
const TARGET_MAX_LUFS = -5;

const blockLufs = (meanSquare: number): number => (meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : -Infinity);
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Ziel in LUFS (geklemmt); NaN = nicht angleichen. */
export function loudnessFollowTarget(follow: unknown, target: unknown): number {
  if ((follow !== true && follow !== 1) || typeof target !== 'number' || !Number.isFinite(target)) return Number.NaN;
  return Math.max(TARGET_MIN_LUFS, Math.min(TARGET_MAX_LUFS, target));
}

/**
 * masterMONK-Session-Settings → Parameter der Master-Stufe: der Abschnitt `backendMain` plus das
 * Lautheitsziel, die Mastering-Kette `suite` und `rack` (Input, Low Cut, Tilt, Attack, Release aus `masterMe`). Gleiche Auswertung in Backend-Main und Monitor.
 */
export function masterMainParameters(settings: unknown): Record<string, unknown> {
  const all = rec(settings);
  const main = rec(all.backendMain), me = rec(all.masterMe);
  const loudnessTarget = loudnessFollowTarget(me.loudness_follow, me.target_loudness);
  const rack = masterRackParameters(me);
  if (Number.isNaN(loudnessTarget) && !rack && !all.suite) return main;
  return { ...main, ...(all.suite ? { suite: all.suite } : {}), ...(Number.isNaN(loudnessTarget) ? {} : { loudnessTarget }), ...(rack ? { rack } : {}) };
}

/** Ziel der Master-Stufe; NaN, wenn masterMONK aus/nicht gehalten ist oder nicht angleicht. */
export function mainLoudnessTarget(pluginActive: boolean | undefined, parameters: unknown): number {
  return pluginActive ? loudnessFollowTarget(true, rec(parameters).loudnessTarget) : Number.NaN;
}

/** Gain in dB, der einem Zielwert mit höchstens 2 dB/s folgt. */
export class MakeupRamp {
  private slewPerFrame: number;
  private value = 0;
  private target = 0;
  private lin = 1;

  constructor(sampleRate: number) { this.slewPerFrame = MAKEUP_SLEW_DB_PER_SEC / sampleRate; }

  setSampleRate(sampleRate: number): void { this.slewPerFrame = MAKEUP_SLEW_DB_PER_SEC / sampleRate; }
  setTarget(db: number): void {
    if (Number.isFinite(db)) this.target = Math.max(-MAKEUP_LIMIT_DB, Math.min(MAKEUP_LIMIT_DB, db));
  }
  get db(): number { return this.value; }
  /** Bei 0 dB in Ruhe darf der Aufrufer die Stufe überspringen. */
  get idle(): boolean { return this.value === 0 && this.target === 0; }

  /** Ein Frame weiter; liefert den linearen Gain. */
  advance(): number {
    if (this.value !== this.target) {
      const d = this.target - this.value;
      this.value = d > this.slewPerFrame ? this.value + this.slewPerFrame
        : d < -this.slewPerFrame ? this.value - this.slewPerFrame : this.target;
      this.lin = Math.pow(10, this.value / 20);
    }
    return this.lin;
  }

  reset(): void { this.value = 0; this.target = 0; this.lin = 1; }
}

/** Lautheitsmessung plus Regelung; der Aufrufer liefert je Frame die K-bewertete Leistung aller Kanäle. */
export class LoudnessFollow {
  readonly ramp: MakeupRamp;
  private readonly hopMeanSquare = new Float64Array(SHORT_TERM_HOPS);
  private readonly histCount = new Float64Array(HIST_BINS);
  private readonly histEnergy = new Float64Array(HIST_BINS);
  private hopFrames: number;
  private hopPos = 0;
  private hopFill = 0;
  private hopsFilled = 0;
  private hopEnergy = 0;
  private momentary = -Infinity;
  private shortTerm = -Infinity;

  constructor(sampleRate: number) {
    this.ramp = new MakeupRamp(sampleRate);
    this.hopFrames = Math.max(1, Math.round(HOP_SEC * sampleRate));
  }

  setSampleRate(sampleRate: number): void {
    this.ramp.setSampleRate(sampleRate);
    this.hopFrames = Math.max(1, Math.round(HOP_SEC * sampleRate));
  }

  get momentaryLufs(): number { return this.momentary; }
  get shortTermLufs(): number { return this.shortTerm; }

  /** Integrierte Lautheit mit BS.1770-4-Gating (absolut −70 LUFS, relativ −10 LU). */
  get integratedLufs(): number {
    let n = 0;
    let e = 0;
    for (let b = 0; b < HIST_BINS; b++) { n += this.histCount[b]; e += this.histEnergy[b]; }
    if (n === 0) return -Infinity;
    const rel = blockLufs(e / n) - 10;
    const start = Math.max(0, Math.ceil((rel - HIST_MIN_LUFS) * 10));
    n = 0; e = 0;
    for (let b = start; b < HIST_BINS; b++) { n += this.histCount[b]; e += this.histEnergy[b]; }
    return n === 0 ? -Infinity : blockLufs(e / n);
  }

  /** `targetLufs` = NaN: nur messen. */
  addFrame(kPower: number, targetLufs: number): void {
    this.hopEnergy += kPower;
    if (++this.hopPos >= this.hopFrames) this.finishHop(targetLufs);
  }

  /** 100-ms-Hop abschließen: Momentary/Short-term, Gating-Histogramm, Regelziel. */
  private finishHop(targetLufs: number): void {
    const slot = this.hopFill;
    this.hopMeanSquare[slot] = this.hopEnergy / this.hopFrames;
    this.hopFill = slot + 1 === SHORT_TERM_HOPS ? 0 : slot + 1;
    if (this.hopsFilled < SHORT_TERM_HOPS) this.hopsFilled++;
    this.hopEnergy = 0;
    this.hopPos = 0;

    let m = 0;
    let s = 0;
    for (let k = 0; k < this.hopsFilled; k++) {
      let idx = slot - k;
      if (idx < 0) idx += SHORT_TERM_HOPS;
      const v = this.hopMeanSquare[idx];
      s += v;
      if (k < MOMENTARY_HOPS) m += v;
    }
    if (this.hopsFilled >= MOMENTARY_HOPS) {
      const mMs = m / MOMENTARY_HOPS;
      this.momentary = blockLufs(mMs);
      // 400-ms-Blöcke mit 75 % Überlappung → Integrated-Gating (absolut −70 LUFS).
      if (this.momentary > HIST_MIN_LUFS) {
        const bin = Math.min(HIST_BINS - 1, Math.floor((this.momentary - HIST_MIN_LUFS) * 10));
        this.histCount[bin] += 1;
        this.histEnergy[bin] += mMs;
      }
    }
    this.shortTerm = blockLufs(s / this.hopsFilled);
    if (!Number.isNaN(targetLufs) && this.shortTerm > HIST_MIN_LUFS) this.ramp.setTarget(targetLufs - this.shortTerm);
  }

  /** Messung neu beginnen; der laufende Gain bleibt (kein Pegelsprung). */
  clearMeasurement(): void {
    this.hopMeanSquare.fill(0);
    this.histCount.fill(0);
    this.histEnergy.fill(0);
    this.hopPos = 0;
    this.hopFill = 0;
    this.hopsFilled = 0;
    this.hopEnergy = 0;
    this.momentary = -Infinity;
    this.shortTerm = -Infinity;
  }

  reset(): void { this.clearMeasurement(); this.ramp.reset(); }
}

/** Stereo-Stufe des Backend-Main: misst `left/right` und multipliziert den Gain in `gains`. */
export class MainLoudnessStage {
  private readonly follow: LoudnessFollow;
  private readonly kLeft: KWeightingFilter;
  private readonly kRight: KWeightingFilter;
  private engaged = false;

  constructor(sampleRate: number) {
    this.follow = new LoudnessFollow(sampleRate);
    this.kLeft = new KWeightingFilter(sampleRate);
    this.kRight = new KWeightingFilter(sampleRate);
  }

  get makeupDb(): number { return this.follow.ramp.db; }

  /** `targetLufs` = NaN (aus): fährt auf 0 dB zurück und rechnet danach nicht mehr. */
  process(left: ArrayLike<number>, right: ArrayLike<number>, frames: number, targetLufs: number, gains: Float32Array): void {
    const on = !Number.isNaN(targetLufs), ramp = this.follow.ramp;
    if (on !== this.engaged) { this.engaged = on; this.clearMeasurement(); }
    if (!on) ramp.setTarget(0);
    if (!on && ramp.idle) return;
    for (let i = 0; i < frames; i++) {
      gains[i] *= ramp.advance();
      if (on) {
        const l = this.kLeft.process(left[i]), r = this.kRight.process(right[i]);
        this.follow.addFrame(l * l + r * r, targetLufs);
      }
    }
  }

  clearMeasurement(): void { this.follow.clearMeasurement(); this.kLeft.reset(); this.kRight.reset(); }
}
