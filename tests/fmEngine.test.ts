import { describe, expect, it } from 'vitest';
import { DX7_ALGORITHMS, validateDx7Algorithms } from '../src/core/instrument/dx7Algorithms';
import { dx7LevelToDb, dx7RateToDbPerSecond, FmVoice, renderFmPatch, type Dx7Patch } from '../src/core/instrument/fmEngine';
import { DX7_PRESETS } from '../src/core/instrument/dx7Presets';
import { initDx7Patch } from '../src/core/instrument/dx7Sysex';
import { amplitudeAt, centroid, peak, rms, SR } from './syntiHelpers';

/** Besselfunktion J_n(x) – Referenz für die Seitenbänder einer FM. */
function bessel(n: number, x: number): number {
  let s = 0;
  const steps = 2000;
  for (let i = 0; i < steps; i++) { const t = (Math.PI * (i + 0.5)) / steps; s += Math.cos(n * t - x * Math.sin(t)); }
  return s / steps;
}
const patch = (change: (p: Dx7Patch) => void): Dx7Patch => { const p = initDx7Patch('Test'); change(p); return p; };
const render = (p: Dx7Patch, note = 60, seconds = 0.5, velocity = 1, releaseAfter?: number) =>
  renderFmPatch(p, { sampleRate: SR, note, velocity, durationSeconds: seconds, releaseAfter });

describe('6-Operatoren-FM (DX7-Bauart)', () => {
  it('32 Algorithmen: Aufbau gültig, Stichproben stimmen mit der bekannten Tafel überein', () => {
    expect(validateDx7Algorithms().ok).toBe(true);
    expect(DX7_ALGORITHMS).toHaveLength(32);
    const carriers = (n: number) => DX7_ALGORITHMS[n - 1].carrierCount;
    expect([1, 5, 16, 22, 31, 32].map(carriers)).toEqual([2, 3, 1, 4, 5, 6]);
    // Algorithmus 4: Rückkopplung läuft von Operator 4 über die Kette nach 6.
    expect([DX7_ALGORITHMS[3].feedbackFrom, DX7_ALGORITHMS[3].feedbackTo]).toEqual([3, 5]);
  });

  it('Tonhöhe: C4 liegt bei 261,63 Hz, Verhältnis und feste Frequenz stimmen', () => {
    const sine = render(initDx7Patch(), 60, 0.5);
    expect(amplitudeAt(sine, 261.63, SR, 4800)).toBeGreaterThan(20 * amplitudeAt(sine, 277.2, SR, 4800));
    const third = render(patch((p) => { p.operators[0].coarse = 3; }), 60, 0.5);
    expect(amplitudeAt(third, 784.88, SR, 4800)).toBeGreaterThan(0.5);
    const fixed = render(patch((p) => { Object.assign(p.operators[0], { fixed: true, coarse: 3, fine: 0 }); }), 72, 0.5);
    expect(amplitudeAt(fixed, 1000, SR, 4800)).toBeGreaterThan(0.5);
  });

  it('Seitenbänder folgen der FM-Theorie (Besselfunktionen)', () => {
    // Algorithmus 1: Operator 2 moduliert Operator 1; Verhältnis 1 : 0,5 trennt die Bänder.
    const level = 79;
    const p = patch((x) => { Object.assign(x.operators[1], { level, coarse: 0, velocitySensitivity: 0 }); x.operators[0].velocitySensitivity = 0; });
    const out = render(p, 84, 0.6);
    const f = 1046.5;
    const index = 2 * Math.PI * 2.087 * 10 ** (dx7LevelToDb(level) / 20);
    for (const n of [0, 1, 2]) {
      const expected = Math.abs(n === 0 ? bessel(0, index) : bessel(n, index));
      const scale = 1 / Math.sqrt(2); // zwei Träger teilen sich den Pegel
      expect(amplitudeAt(out, f + n * f * 0.5, SR, 4800) / scale).toBeCloseTo(expected, 1);
    }
  });

  it('Hüllkurve: Abfall in dB/s entspricht der Rate, Loslassen endet in Stille', () => {
    const p = patch((x) => { Object.assign(x.operators[0], { rates: [99, 30, 99, 60], levels: [99, 0, 0, 0] }); });
    const out = render(p, 60, 2.5);
    const drop = 20 * Math.log10(rms(out, 0.3 * SR, 0.4 * SR) / rms(out, 1.3 * SR, 1.4 * SR));
    expect(drop).toBeGreaterThan(dx7RateToDbPerSecond(30) * 0.95);
    expect(drop).toBeLessThan(dx7RateToDbPerSecond(30) * 1.05);
    const released = render(initDx7Patch(), 60, 1.5, 1, 0.3);
    expect(rms(released, 0.2 * SR, 0.3 * SR)).toBeGreaterThan(0.3);
    expect(peak(released, 1.2 * SR)).toBeLessThan(1e-4);
    const voice = new FmVoice(SR);
    voice.start(initDx7Patch(), 60, 1);
    const buf = new Float32Array(16);
    voice.render(buf, 0, 16, 1, 1);
    voice.release();
    let blocks = 0;
    while (voice.active && blocks < 20000) { voice.render(buf, 0, 16, 1, 1); blocks++; }
    expect(voice.active).toBe(false);
  });

  it('Pegel und Raten sind monoton', () => {
    for (let l = 1; l <= 99; l++) expect(dx7LevelToDb(l)).toBeGreaterThan(dx7LevelToDb(l - 1));
    expect(dx7LevelToDb(99)).toBe(0);
    for (let r = 4; r <= 99; r += 4) expect(dx7RateToDbPerSecond(r)).toBeGreaterThan(dx7RateToDbPerSecond(r - 4));
  });

  it('Anschlag, Rückkopplung, LFO, Tastaturkurve und Tonhöhenhülle wirken messbar', () => {
    const vel = patch((p) => { p.operators[0].velocitySensitivity = 7; });
    expect(rms(render(vel, 60, 0.3, 1))).toBeGreaterThan(2 * rms(render(vel, 60, 0.3, 0.2)));
    const fb = (feedback: number) => centroid(render(patch((p) => {
      p.algorithm = 32; p.feedback = feedback; p.operators[0].level = 0; p.operators[5].level = 99;
    }), 60, 0.3), 2000);
    expect(fb(7)).toBeGreaterThan(fb(0) * 1.8);
    const trem = render(patch((p) => { p.lfo = { ...p.lfo, speed: 40, ampDepth: 99, wave: 4 }; p.operators[0].ampModSens = 3; }), 60, 1);
    let lo = 1, hi = 0;
    for (let i = 4800; i < trem.length - 480; i += 480) { const r = rms(trem, i, i + 480); lo = Math.min(lo, r); hi = Math.max(hi, r); }
    expect(hi / lo).toBeGreaterThan(10);
    const vib = render(patch((p) => { p.lfo = { ...p.lfo, speed: 40, pitchDepth: 99, pitchSens: 7, wave: 4 }; }), 60, 1);
    expect(amplitudeAt(vib, 261.63, SR, 4800)).toBeLessThan(0.5 * amplitudeAt(render(initDx7Patch(), 60, 1), 261.63, SR, 4800));
    const scaled = patch((p) => { Object.assign(p.operators[0], { rightDepth: 60, rightCurve: 0 }); });
    expect(rms(render(scaled, 96, 0.3))).toBeLessThan(0.3 * rms(render(scaled, 48, 0.3)));
    const drop = render(patch((p) => { p.pitchEg = { rates: [99, 20, 20, 20], levels: [99, 50, 50, 99] }; }), 48, 0.2);
    expect(centroid(drop, 0, 1024)).toBeGreaterThan(400);
  });

  it('alle eigenen Klänge sind hörbar, endlich, deterministisch und verschieden', () => {
    const seen = new Set<string>();
    for (const p of DX7_PRESETS) {
      const a = render(p, 60, 0.3, 0.8), b = render(p, 60, 0.3, 0.8);
      expect(rms(a), p.name).toBeGreaterThan(0.01);
      expect(a.every(Number.isFinite), p.name).toBe(true);
      expect(a).toEqual(b);
      seen.add([centroid(a, 0, 8192).toFixed(1), rms(a).toFixed(4)].join());
    }
    expect(seen.size).toBe(DX7_PRESETS.length);
  });
});
