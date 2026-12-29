/**
 * dspMONK Kompressor und Limiter je Quelle (Betreiber 2026-12-29: Regler anschließen)
 * ==================================================================================
 * Teil von `SourceDspStage`, also dieselbe Rechnung in Backend-Main und Monitor.
 * Beide Stufen laufen OHNE Lookahead und damit ohne Latenz:
 *  - Kompressor: Feed-forward, Soft-Knee 6 dB, Attack 10 ms, Release 100 ms, Makeup.
 *  - Limiter: sofortiger Attack, Release 60 ms; Kennlinie Threshold/Ratio, Ceiling ist hart.
 * Kanäle gekoppelt (Stereobild bleibt). Beide aus = keine Rechnung. Den Main schützt weiter
 * allein der True-Peak-Limiter von masterMONK.
 */
import { compressorCurveDb, smoothingCoefficient, toDb } from './dynamicsMath';

const num = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

const KNEE_DB = 6;
const ATTACK_SEC = 0.01;
const RELEASE_SEC = 0.1;
const LIMITER_RELEASE_SEC = 0.06;
/** Ein-/Ausblenden der Stufen und Gleiten des Makeups. */
const SWITCH_SEC = 0.005;
const DB_TO_LN = Math.LN10 / 20;
const FLOOR_DB = 1e-6;

export class SourceDynamics {
  private readonly attack: number;
  private readonly release: number;
  private readonly limiterRelease: number;
  private readonly glide: number;
  private readonly switchStep: number;
  private peakDb = 0;
  private grDb = 0;
  private limiterGrDb = 0;
  private makeupDb = 0;
  private compWet = 0;
  private limWet = 0;

  constructor(sampleRate: number) {
    this.attack = smoothingCoefficient(ATTACK_SEC, sampleRate);
    this.release = smoothingCoefficient(RELEASE_SEC, sampleRate);
    this.limiterRelease = 1 - smoothingCoefficient(LIMITER_RELEASE_SEC, sampleRate);
    this.glide = smoothingCoefficient(SWITCH_SEC, sampleRate);
    this.switchStep = 1 / Math.max(1, Math.round(SWITCH_SEC * sampleRate));
  }

  /** Aktuelle Absenkung beider Stufen in dB (≥ 0). */
  get gainReductionDb(): number { return this.grDb * this.compWet + this.limiterGrDb * this.limWet; }

  /** Bearbeitet die ersten `n` Samples in place; `p` = `dsp.backendMain`. */
  process(channels: Float32Array[], n: number, p: Record<string, unknown>): void {
    const compOn = p.compOn === true, limOn = p.limOn === true;
    if (!compOn && !limOn && this.compWet === 0 && this.limWet === 0) return;
    const threshold = num(p.compThreshold, -18, -60, 0), ratio = num(p.compRatio, 3, 1, 20);
    const makeupTarget = num(p.compMakeup, 0, 0, 24);
    const limThreshold = num(p.limThreshold, -6, -30, 0), limRatio = num(p.limRatio, 20, 1, 40);
    const ceilingDb = num(p.limCeiling, -1, -12, 0);
    const kneeLow = threshold - KNEE_DB / 2, limStart = Math.min(limThreshold, ceilingDb);
    if (this.compWet === 0) { this.peakDb = 0; this.grDb = 0; this.makeupDb = makeupTarget; }
    if (this.limWet === 0) this.limiterGrDb = 0;
    for (let i = 0; i < n; i++) {
      this.compWet = compOn ? Math.min(1, this.compWet + this.switchStep) : Math.max(0, this.compWet - this.switchStep);
      this.limWet = limOn ? Math.min(1, this.limWet + this.switchStep) : Math.max(0, this.limWet - this.switchStep);
      let peak = 0;
      for (let ch = 0; ch < channels.length; ch++) {
        const a = Math.abs(channels[ch][i]);
        if (a > peak) peak = a;
      }
      const levelDb = toDb(peak);
      let gainDb = 0;
      if (this.compWet > 0) {
        const want = levelDb > kneeLow ? Math.max(0, levelDb - compressorCurveDb(levelDb, threshold, ratio, KNEE_DB)) : 0;
        const relaxed = this.peakDb + this.release * (want - this.peakDb);
        this.peakDb = want > relaxed ? want : relaxed;
        this.grDb += this.attack * (this.peakDb - this.grDb);
        if (this.peakDb < FLOOR_DB) this.peakDb = 0;
        if (this.grDb < FLOOR_DB) this.grDb = 0;
        this.makeupDb += this.glide * (makeupTarget - this.makeupDb);
        gainDb = (this.makeupDb - this.grDb) * this.compWet;
      }
      if (this.limWet > 0) {
        const inDb = levelDb + gainDb;
        const want = inDb > limStart
          ? Math.max(0, inDb - Math.min(ceilingDb, compressorCurveDb(inDb, limThreshold, limRatio, 0))) : 0;
        const relaxed = this.limiterGrDb * this.limiterRelease;
        this.limiterGrDb = want > relaxed ? want : relaxed < FLOOR_DB ? 0 : relaxed;
        gainDb -= this.limiterGrDb * this.limWet;
      }
      if (gainDb === 0) continue;
      const gain = Math.exp(gainDb * DB_TO_LN);
      for (let ch = 0; ch < channels.length; ch++) channels[ch][i] *= gain;
    }
  }

  reset(): void {
    this.peakDb = 0; this.grDb = 0; this.limiterGrDb = 0; this.compWet = 0; this.limWet = 0;
  }
}
