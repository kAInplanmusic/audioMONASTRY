/**
 * masterMONK „Eingang & Klang“ (Betreiber 2026-12-29: Regler anschließen) – EINE Rechnung
 * =====================================================================================
 * Input (Pegel), Low Cut (Hochpass 12 dB/Okt.) und Tilt (Kippfilter um 1 kHz) des Racks, dieselbe
 * Klasse in Backend-Main, Monitor (`MasterToneNode`) und Bounce (`MasterPluginAdapter`).
 * Position: hinter eqMONK, vor Lautheitsmessung, Master-Gain und Limiter-Stufe.
 *
 * Neutral (0 dB, Low Cut 10 Hz = aus, Tilt 0) = keine Rechnung, bitgleich. Keine Latenz.
 * Alle Wechsel gleiten; allokationsfrei nach der Anlage.
 */

type Block = Float32Array | Float64Array;

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const num = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

/** Rack-Werte (`masterMe`), die in Main, Monitor und Export wirken. */
export const MASTER_RACK_PARAMS = ['input_gain', 'highpass_freq', 'tilt_gain', 'attack', 'release'] as const;

/** Unterster Reglerwert von Low Cut = aus. */
export const MASTER_LOW_CUT_OFF_HZ = 10;
const LOW_CUT_MAX_HZ = 120;
const INPUT_MAX_DB = 12;
const TILT_MAX_DB = 6;
/** Drehpunkt des Tilt: hier ändert sich nichts. */
const TILT_PIVOT_HZ = 1000;
/** Gleitzeit der Regler und Stützstellenabstand der Koeffizienten. */
const GLIDE_SEC = 0.01;
const STEP = 16;
const SNAP = 1e-4;

export interface MasterToneSettings { inputDb: number; lowCutHz: number; tiltDb: number }
export const MASTER_TONE_NEUTRAL: Readonly<MasterToneSettings> = Object.freeze({ inputDb: 0, lowCutHz: MASTER_LOW_CUT_OFF_HZ, tiltDb: 0 });

/** Gespeicherte Rack-Werte aus `masterMe`; ohne gültigen Wert `null` (Stufe neutral). */
export function masterRackParameters(masterMe: unknown): Record<string, number> | null {
  const me = rec(masterMe);
  let out: Record<string, number> | null = null;
  for (const name of MASTER_RACK_PARAMS) {
    const v = me[name];
    if (typeof v === 'number' && Number.isFinite(v)) (out ??= {})[name] = v;
  }
  return out;
}

/** Geklemmte Werte; masterMONK aus oder nichts gespeichert = neutral. */
export function masterToneSettings(pluginActive: boolean | undefined, rack: unknown): MasterToneSettings {
  if (!pluginActive) return MASTER_TONE_NEUTRAL;
  const r = rec(rack), d = MASTER_TONE_NEUTRAL;
  return {
    inputDb: num(r.input_gain, d.inputDb, -INPUT_MAX_DB, INPUT_MAX_DB),
    lowCutHz: num(r.highpass_freq, d.lowCutHz, MASTER_LOW_CUT_OFF_HZ, LOW_CUT_MAX_HZ),
    tiltDb: num(r.tilt_gain, d.tiltDb, -TILT_MAX_DB, TILT_MAX_DB),
  };
}

export class MasterToneStage {
  private readonly tiltLow: Float64Array;
  private readonly svf1: Float64Array;
  private readonly svf2: Float64Array;
  private rate = 0;
  private coef = 1;
  private inputDb = 0;
  private tiltDb = 0;
  private cutHz = MASTER_LOW_CUT_OFF_HZ;
  private cutWet = 0;

  constructor(sampleRate: number, private readonly maxChannels = 2) {
    this.tiltLow = new Float64Array(maxChannels);
    this.svf1 = new Float64Array(maxChannels);
    this.svf2 = new Float64Array(maxChannels);
    this.setSampleRate(sampleRate);
  }

  setSampleRate(sampleRate: number): void {
    if (sampleRate === this.rate) return;
    this.rate = sampleRate;
    this.coef = 1 - Math.exp(-STEP / (sampleRate * GLIDE_SEC));
    this.clearFilters();
  }

  /** Neutral und eingeschwungen: der Aufrufer darf die Stufe überspringen. */
  idle(target: Readonly<MasterToneSettings>): boolean {
    return this.inputDb === 0 && this.tiltDb === 0 && this.cutWet === 0
      && target.inputDb === 0 && target.tiltDb === 0 && target.lowCutHz <= MASTER_LOW_CUT_OFF_HZ;
  }

  /** Bearbeitet die ersten `frames` Samples der Kanäle in place. */
  process(channels: Block[], frames: number, target: Readonly<MasterToneSettings>): void {
    const wetTarget = target.lowCutHz > MASTER_LOW_CUT_OFF_HZ ? 1 : 0;
    if (this.idle(target)) return;
    const chans = Math.min(channels.length, this.maxChannels), sr = this.rate;
    if (this.cutWet === 0 && wetTarget === 1) {
      // Frisch einblenden: Startfrequenz ohne Gleiten, leere Filter.
      this.cutHz = target.lowCutHz; this.svf1.fill(0); this.svf2.fill(0);
    }
    for (let start = 0; start < frames; start += STEP) {
      const end = Math.min(frames, start + STEP), len = end - start;
      const gain0 = Math.pow(10, this.inputDb / 20), hi0 = Math.pow(10, this.tiltDb / 20), wet0 = this.cutWet;
      this.inputDb = this.glide(this.inputDb, target.inputDb);
      this.tiltDb = this.glide(this.tiltDb, target.tiltDb);
      this.cutWet = this.glide(this.cutWet, wetTarget);
      if (wetTarget) this.cutHz = this.glide(this.cutHz, target.lowCutHz);
      const gain1 = Math.pow(10, this.inputDb / 20), hi1 = Math.pow(10, this.tiltDb / 20), wet1 = this.cutWet;
      const tilting = hi0 !== 1 || hi1 !== 1, cutting = wet0 > 0 || wet1 > 0;
      // Tilt 1. Ordnung (A·s + w)/(s + A·w): −t dB unten, +t dB oben, genau 0 dB am Drehpunkt.
      const w = Math.tan(Math.PI * Math.min(0.45, TILT_PIVOT_HZ / sr)) * hi1, tiltG = w / (1 + w);
      // Hochpass 2. Ordnung (Butterworth) als TPT-Zustandsfilter.
      const g = cutting ? Math.tan(Math.PI * this.cutHz / sr) : 0, k = Math.SQRT2, a1 = 1 / (1 + g * (g + k));
      for (let ch = 0; ch < chans; ch++) {
        const buf = channels[ch];
        let lp = this.tiltLow[ch], s1 = this.svf1[ch], s2 = this.svf2[ch];
        for (let i = 0; i < len; i++) {
          const f = (i + 1) / len;
          let x = buf[start + i] * (gain0 + (gain1 - gain0) * f);
          if (!Number.isFinite(x)) x = 0;
          if (cutting) {
            const hp = (x - (g + k) * s1 - s2) * a1;
            const v1 = g * hp, bp = v1 + s1;
            s1 = bp + v1;
            const v2 = g * bp, low = v2 + s2;
            s2 = low + v2;
            x += (hp - x) * (wet0 + (wet1 - wet0) * f);
          }
          if (tilting) {
            const v = (x - lp) * tiltG, low = v + lp;
            lp = low + v;
            const hi = hi0 + (hi1 - hi0) * f;
            x = (x - low) * hi + low / hi;
          }
          buf[start + i] = x;
        }
        this.tiltLow[ch] = clean(lp); this.svf1[ch] = clean(s1); this.svf2[ch] = clean(s2);
      }
    }
  }

  private glide(value: number, target: number): number {
    const next = value + (target - value) * this.coef;
    return Math.abs(target - next) < SNAP ? target : next;
  }

  /** Filterinhalt leeren; die Regler bleiben stehen (kein Pegelsprung). */
  clearFilters(): void { this.tiltLow.fill(0); this.svf1.fill(0); this.svf2.fill(0); }

  reset(): void {
    this.clearFilters();
    this.inputDb = 0; this.tiltDb = 0; this.cutWet = 0; this.cutHz = MASTER_LOW_CUT_OFF_HZ;
  }
}

/** Selbstheilung (NaN/Inf) und Denormal-Schutz des Filterzustands. */
function clean(v: number): number {
  return v > 1e-20 && v < 1e6 || v < -1e-20 && v > -1e6 ? v : 0;
}
