/** Tempo-Erkennung: Ab 120 BPM kam früher das halbe Tempo heraus (128 → 64, 150 → 100). */
import { describe, expect, it } from 'vitest';
import { analyzeSamplesSync } from '../src/utils/audioAnalyzer';

const RATE = 44_100, SECONDS = 20;
function track(bpm: number, hats: boolean, snare: boolean): Float32Array {
  let seed = 1;
  const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 1073741823 - 1; };
  const beat = 60 / bpm;
  return Float32Array.from({ length: RATE * SECONDS }, (_, i) => {
    const t = i / RATE, on = t % beat, off = (t + beat / 2) % beat, n = noise();
    return 0.6 * (0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.6 * Math.exp(-on * 35) * Math.sin(2 * Math.PI * 60 * on)
      + (hats ? 0.2 * Math.exp(-off * 90) * n : 0) + (snare && Math.floor(t / beat) % 2 ? 0.35 * Math.exp(-on * 25) * n : 0));
  });
}

describe('Tempo-Erkennung', () => {
  it.each([90, 100, 110, 120, 124, 128, 132, 140, 150])('%i BPM mit Kick, Hats und Snare', (bpm) => {
    for (const [hats, snare] of [[false, false], [true, false], [true, true]]) {
      expect(Math.abs(analyzeSamplesSync(track(bpm, hats, snare), RATE, SECONDS).bpm - bpm)).toBeLessThanOrEqual(0.5);
    }
  });

  it('krumme Tempi bleiben krumm', () => {
    expect(analyzeSamplesSync(track(127.4, true, true), RATE, SECONDS).bpm).toBeCloseTo(127.4, 0);
  });
});
