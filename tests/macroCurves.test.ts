import { describe, expect, it } from 'vitest';
import {
  BUILD_THRESHOLD, FILTER_DEAD_ZONE, HIGHPASS_MAX_HZ, HIGHPASS_OPEN_HZ, LOWPASS_MIN_HZ, LOWPASS_OPEN_HZ,
  buildMacroActive, filterMacro, fxMacroWet, shouldApplyMacro,
} from '../src/core/mixer/macroCurves';

const cutoff = (v: number): number => {
  const f = filterMacro(v);
  if (f.kind === 'bypass') throw new Error(`bypass at ${v}`);
  return f.cutoffHz;
};

describe('macroCurves: Makro 1 (bipolarer Filter)', () => {
  it('Mitte und Totzone = Bypass', () => {
    for (const v of [0, 0.01, -0.01, FILTER_DEAD_ZONE / 2]) expect(filterMacro(v).kind).toBe('bypass');
    expect(filterMacro(Number.NaN).kind).toBe('bypass');
  });

  it('Endpunkte und Typ', () => {
    expect(filterMacro(-1)).toEqual({ kind: 'lowpass', cutoffHz: LOWPASS_MIN_HZ });
    expect(filterMacro(1)).toEqual({ kind: 'highpass', cutoffHz: HIGHPASS_MAX_HZ });
    expect(cutoff(-(FILTER_DEAD_ZONE + 1e-9))).toBeCloseTo(LOWPASS_OPEN_HZ, 0);
    expect(cutoff(FILTER_DEAD_ZONE + 1e-9)).toBeCloseTo(HIGHPASS_OPEN_HZ, 3);
    expect(filterMacro(-5)).toEqual(filterMacro(-1));
    expect(filterMacro(5)).toEqual(filterMacro(1));
  });

  it('streng monoton und ohne Klemm-Plateau', () => {
    const steps = 200;
    let prevLp = Infinity;
    let prevHp = 0;
    for (let i = 1; i <= steps; i++) {
      const m = FILTER_DEAD_ZONE + ((1 - FILTER_DEAD_ZONE) * i) / steps;
      const lp = cutoff(-m);
      const hp = cutoff(m);
      expect(lp).toBeLessThan(prevLp);
      expect(hp).toBeGreaterThan(prevHp);
      expect(lp).toBeGreaterThanOrEqual(LOWPASS_MIN_HZ - 1e-9);
      expect(hp).toBeLessThanOrEqual(HIGHPASS_MAX_HZ + 1e-9);
      prevLp = lp;
      prevHp = hp;
    }
    // Früherer Fehler: v < −0,3 klemmte auf 50 Hz.
    expect(cutoff(-0.5)).toBeGreaterThan(cutoff(-0.9));
  });

  it('logarithmisch: gleiche Wegstücke = gleiche Frequenzverhältnisse', () => {
    const at = (t: number) => cutoff(-(FILTER_DEAD_ZONE + (1 - FILTER_DEAD_ZONE) * t));
    expect(at(0.25) / at(0.5)).toBeCloseTo(at(0.5) / at(0.75), 6);
    expect(at(0.5)).toBeCloseTo(Math.sqrt(LOWPASS_OPEN_HZ * LOWPASS_MIN_HZ), 3);
  });
});

describe('macroCurves: Makro 2/3', () => {
  it('FX-Anteil geklemmt', () => {
    expect(fxMacroWet(-1)).toBe(0);
    expect(fxMacroWet(0.4)).toBe(0.4);
    expect(fxMacroWet(3)).toBe(1);
    expect(fxMacroWet(Number.NaN)).toBe(0);
  });
  it('Build-up-Schwelle', () => {
    expect(buildMacroActive(BUILD_THRESHOLD)).toBe(false);
    expect(buildMacroActive(0.51)).toBe(true);
    expect(buildMacroActive(5)).toBe(true);
  });
});

describe('macroCurves: FX LOCK', () => {
  it('sperrt Makro 2 und 3, nicht Makro 1', () => {
    expect(shouldApplyMacro('fx', true, 0.8, 0.2)).toBe(false);
    expect(shouldApplyMacro('build', true, 0.8, 0.2)).toBe(false);
    expect(shouldApplyMacro('flt', true, 0.8, 0.2)).toBe(true);
  });
  it('ohne Lock nur bei Änderung; nach Entsperren wird nachgezogen', () => {
    expect(shouldApplyMacro('fx', false, 0.2, 0.2)).toBe(false);
    expect(shouldApplyMacro('fx', false, 0.8, 0.2)).toBe(true);
    // während Lock geändert, lastApplied bleibt alt → nach Unlock anwenden
    const last = 0.2;
    expect(shouldApplyMacro('build', true, 0.9, last)).toBe(false);
    expect(shouldApplyMacro('build', false, 0.9, last)).toBe(true);
  });
});
