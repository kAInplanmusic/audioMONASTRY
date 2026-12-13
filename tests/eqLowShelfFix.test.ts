/**
 * B7: Low-Shelf im ParametricEqNode (Backend-Main/PA und Monitor-Main-Anteil).
 * Vorher war a1 falsch (Pol genau bei z = 1, Integrator bei DC): bei −12 dB
 * kamen bei 10 Hz +1,9 dB heraus statt rund −12 dB.
 */
import { describe, expect, it } from 'vitest';
import { computeBiquadCoefficients } from '../src/core/audio/nodes/processingNodes';
import { biquadMagnitude, isStableBiquad } from '../shared/eqMath';

const db = (x: number) => 20 * Math.log10(x);
const coeffs = (type: 'lowshelf' | 'highshelf', f: number, g: number, q: number, sr: number) =>
  computeBiquadCoefficients(type, f, g, q, sr, new Float64Array(5));

describe('Low-Shelf nach RBJ (B7)', () => {
  for (const sr of [44100, 48000, 96000, 192000]) {
    it(`ist stabil und hat den richtigen Betrag bei ${sr} Hz`, () => {
      for (const g of [-24, -12, -6, 6, 12, 24]) {
        const co = coeffs('lowshelf', 40, g, 1.5, sr);
        expect(isStableBiquad(co)).toBe(true);
        // Tief unter der Eckfrequenz: Shelf-Gain (Q 1,5 erzeugt leichtes Überschwingen).
        expect(Math.abs(db(biquadMagnitude(co, 5, sr)) - g)).toBeLessThan(1.5);
        // Weit darüber: durchlässig.
        expect(Math.abs(db(biquadMagnitude(co, 5000, sr)))).toBeLessThan(0.05);
      }
    });
  }

  it('senkt bei −12 dB wirklich ab (vorher +1,9 dB bei 10 Hz)', () => {
    const co = coeffs('lowshelf', 40, -12, 1.5, 48000);
    expect(db(biquadMagnitude(co, 10, 48000))).toBeLessThan(-11);
  });

  it('hat bei der Eckfrequenz den halben Gain wie beim RBJ-Shelf', () => {
    for (const g of [-12, 12]) {
      const co = coeffs('lowshelf', 220, g, 0.707, 48000);
      expect(db(biquadMagnitude(co, 220, 48000))).toBeCloseTo(g / 2, 1);
    }
  });

  it('High-Shelf bleibt unverändert spiegelbildlich', () => {
    const lo = coeffs('lowshelf', 1000, 12, 0.707, 48000);
    const hi = coeffs('highshelf', 1000, 12, 0.707, 48000);
    expect(isStableBiquad(hi)).toBe(true);
    expect(db(biquadMagnitude(hi, 20000, 48000))).toBeGreaterThan(11);
    expect(db(biquadMagnitude(lo, 20, 48000))).toBeGreaterThan(11);
  });

  it('bleibt bei 0 dB exakt transparent', () => {
    expect(Array.from(coeffs('lowshelf', 40, 0, 1.5, 48000))).toEqual([1, 0, 0, 0, 0]);
  });
});
