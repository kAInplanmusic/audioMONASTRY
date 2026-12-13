import { describe, expect, it } from 'vitest';
import { EQ_BANDS, EQ_GAIN_MAX_DB, EQ_GAIN_MIN_DB } from '../shared/eqBands';
import {
  biquadCoefficients,
  biquadMagnitude,
  chainMagnitude,
  chainResponseDb,
  clampEqFreq,
  clampEqGain,
  clampEqQ,
  isStableBiquad,
  logFrequencyGrid,
  recommendPreamp,
  writeBiquadCoefficients,
  type BiquadFilterType,
  type EqBandParams,
} from '../shared/eqMath';

const SR = 48000;

function expectCoeffs(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(5);
  for (let i = 0; i < 5; i++) expect(actual[i]).toBeCloseTo(expected[i], 12);
}

// Referenzwerte: unabhängige Cookbook-Rechnung (RBJ, 48 kHz). Shelves nutzen die
// Steilheitsform S; S = 1 entspricht Q = 1/√2.
describe('eqMath · Koeffizienten gegen Cookbook-Referenz (48 kHz)', () => {
  it('peaking 1 kHz, +6 dB, Q 1', () => {
    expectCoeffs(biquadCoefficients({ type: 'peaking', freq: 1000, gainDb: 6, q: 1 }, SR),
      [1.043953086990335, -1.8953207239365961, 0.8677222847598566, -1.8953207239365961, 0.9116753717501915]);
  });
  it('lowpass 1 kHz, Q 1/√2', () => {
    expectCoeffs(biquadCoefficients({ type: 'lowpass', freq: 1000, gainDb: 0, q: Math.SQRT1_2 }, SR),
      [0.003916126660547383, 0.007832253321094766, 0.003916126660547383, -1.815341082704568, 0.8310055893467576]);
  });
  it('highpass 1 kHz, Q 1/√2', () => {
    expectCoeffs(biquadCoefficients({ type: 'highpass', freq: 1000, gainDb: 0, q: Math.SQRT1_2 }, SR),
      [0.9115866680128315, -1.823173336025663, 0.9115866680128315, -1.815341082704568, 0.8310055893467576]);
  });
  it('lowshelf 200 Hz, +6 dB, S 1', () => {
    expectCoeffs(biquadCoefficients({ type: 'lowshelf', freq: 200, gainDb: 6, q: 1 }, SR),
      [1.0064455778511419, -1.9686123523200318, 0.963120058272841, -1.9688501073857254, 0.9693278810582894]);
  });
  it('highshelf 8 kHz, −6 dB, S 1', () => {
    expectCoeffs(biquadCoefficients({ type: 'highshelf', freq: 8000, gainDb: -6, q: 1 }, SR),
      [0.636265806446984, -0.27582767983349427, 0.13042948703146542, -0.7946195937468365, 0.285487207391792]);
  });
  it('notch: Nullstelle bei der Mittenfrequenz, 1,0 weit weg', () => {
    const co = biquadCoefficients({ type: 'notch', freq: 1000, gainDb: 0, q: 2 }, SR);
    expect(biquadMagnitude(co, 1000, SR)).toBeLessThan(1e-9);
    expect(biquadMagnitude(co, 20, SR)).toBeCloseTo(1, 3);
  });
  it('bandpass: 0 dB Spitze bei der Mittenfrequenz', () => {
    const co = biquadCoefficients({ type: 'bandpass', freq: 2000, gainDb: 0, q: 2 }, SR);
    expect(biquadMagnitude(co, 2000, SR)).toBeCloseTo(1, 9);
    expect(biquadMagnitude(co, 50, SR)).toBeLessThan(0.05);
  });
  it('allpass: Betrag überall 1', () => {
    const co = biquadCoefficients({ type: 'allpass', freq: 1500, gainDb: 0, q: 0.9 }, SR);
    for (const f of logFrequencyGrid(SR, 64)) expect(biquadMagnitude(co, f, SR)).toBeCloseTo(1, 9);
  });
  it('peaking: Betrag bei der Mittenfrequenz = Gain', () => {
    const co = biquadCoefficients({ type: 'peaking', freq: 3000, gainDb: 9, q: 2 }, SR);
    expect(20 * Math.log10(biquadMagnitude(co, 3000, SR))).toBeCloseTo(9, 9);
  });
  it('writeBiquadCoefficients schreibt in ein vorhandenes Float64Array', () => {
    const out = new Float64Array(5);
    writeBiquadCoefficients('peaking', 1000, 6, 1, SR, out);
    expect(out[0]).toBeCloseTo(1.043953086990335, 12);
  });
});

describe('eqMath · Stabilität', () => {
  it('alle Typen über SSOT-Bänder und Extremwerte sind stabil', () => {
    const types: BiquadFilterType[] = ['peaking', 'lowshelf', 'highshelf', 'highpass', 'lowpass', 'notch', 'bandpass', 'allpass'];
    for (const sr of [44100, 48000, 96000, 192000]) {
      for (const type of types) {
        for (const freq of [5, 20, 1000, sr / 2 - 1, sr]) {
          for (const gainDb of [-40, -24, 0, 24, 40]) {
            for (const q of [0.01, 0.1, 1, 18, 100]) {
              expect(isStableBiquad(biquadCoefficients({ type, freq, gainDb, q }, sr))).toBe(true);
            }
          }
        }
      }
    }
  });
  it('instabile Pole und nicht endliche Werte werden verworfen', () => {
    expect(isStableBiquad([1, 0, 0, 0, 1.01])).toBe(false);
    expect(isStableBiquad([1, 0, 0, -2.1, 0.9])).toBe(false);
    expect(isStableBiquad([1, 0, 0, Number.NaN, 0])).toBe(false);
    expect(isStableBiquad([Infinity, 0, 0, 0, 0])).toBe(false);
    expect(isStableBiquad([1, 0, 0])).toBe(false);
    expect(isStableBiquad([1, 0, 0, 0, 0])).toBe(true);
  });
});

describe('eqMath · Klemmen', () => {
  it('Frequenz liegt in [20 Hz, unter Nyquist]', () => {
    expect(clampEqFreq(5, SR)).toBe(20);
    expect(clampEqFreq(30000, SR)).toBeLessThan(SR / 2);
    expect(clampEqFreq(30000, SR)).toBeGreaterThan(SR / 2 * 0.99);
    expect(clampEqFreq(Number.NaN, SR)).toBe(1000);
    expect(clampEqFreq(1000, SR)).toBe(1000);
  });
  it('Q > 0, negatives/null Q verworfen, obere Grenze', () => {
    expect(clampEqQ(-1)).toBeCloseTo(Math.SQRT1_2, 12);
    expect(clampEqQ(0)).toBeCloseTo(Math.SQRT1_2, 12);
    expect(clampEqQ(0.01)).toBe(0.1);
    expect(clampEqQ(1000)).toBe(18);
    expect(clampEqQ(Number.NaN, 2)).toBe(2);
  });
  it('Gain auf die SSOT-Grenzen ±24 dB', () => {
    expect(clampEqGain(40)).toBe(EQ_GAIN_MAX_DB);
    expect(clampEqGain(-40)).toBe(EQ_GAIN_MIN_DB);
    expect(clampEqGain(Number.NaN)).toBe(0);
    expect(clampEqGain(3.5)).toBe(3.5);
  });
});

const ssotChain = (gains: number[]): EqBandParams[] =>
  EQ_BANDS.map((b, i) => ({ type: b.type, freq: b.freq, q: b.q, gainDb: gains[i] ?? 0 }));

describe('eqMath · Kette und Vorpegel', () => {
  it('12-Band-Kette bei 0 dB ist 1,0 über das ganze Band', () => {
    const chain = ssotChain([]);
    for (const sr of [48000, 96000]) {
      for (const f of logFrequencyGrid(sr, 256)) expect(chainMagnitude(chain, f, sr)).toBeCloseTo(1, 9);
    }
  });
  it('chainResponseDb addiert die dB der Einzelbänder', () => {
    const chain: EqBandParams[] = [
      { type: 'peaking', freq: 1000, gainDb: 6, q: 1 },
      { type: 'peaking', freq: 1000, gainDb: 3, q: 1 },
    ];
    expect(chainResponseDb(chain, [1000], SR)[0]).toBeCloseTo(9, 9);
  });
  it('recommendPreamp: flach -> 0 dB, Anhebung -> negativer Vorpegel', () => {
    expect(recommendPreamp(ssotChain([]), SR).preampDb).toBe(0);
    const r = recommendPreamp([{ type: 'peaking', freq: 1000, gainDb: 6, q: 4 }], SR);
    expect(r.maxGainDb).toBeCloseTo(6, 6);
    expect(r.preampDb).toBeCloseTo(-6, 6);
    const withReserve = recommendPreamp([{ type: 'peaking', freq: 1000, gainDb: 6, q: 4 }], SR, 1);
    expect(withReserve.preampDb).toBeCloseTo(-7, 6);
  });
  it('recommendPreamp: nur Absenkung -> 0 dB Vorpegel', () => {
    const r = recommendPreamp(ssotChain(EQ_BANDS.map(() => -6)), SR);
    expect(r.maxGainDb).toBeLessThanOrEqual(1e-9);
    expect(r.preampDb).toBe(0);
  });
  it('recommendPreamp: überlappende Anhebungen summieren sich', () => {
    const r = recommendPreamp([
      { type: 'peaking', freq: 1000, gainDb: 6, q: 1 },
      { type: 'peaking', freq: 1000, gainDb: 6, q: 1 },
    ], SR);
    expect(r.preampDb).toBeCloseTo(-12, 6);
  });
});
