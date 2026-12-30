import { describe, expect, it } from 'vitest';
import { TruePeakDetector } from '../src/core/dsp/truePeak';

describe('True-Peak je Block', () => {
  it('ist bitgleich zum Maximum je Sample, auch bei wechselnder Blockgröße, Stille und Mischbetrieb', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
    const a = new TruePeakDetector(), b = new TruePeakDetector();
    for (const [n, gain] of [[128, 1], [1, 1], [5, .3], [11, 2], [12, .1], [13, 1], [128, 0], [128, 0], [7, 0], [256, .7], [128, 1e-6], [3, 1], [128, 1]]) {
      const x = Float32Array.from({ length: n }, () => random() * gain);
      let expected = 0;
      for (const v of x) expected = Math.max(expected, a.push(v));
      expect(b.blockPeak(x, n)).toBe(expected);
      const v = random();
      expect(b.push(v)).toBe(a.push(v)); // gleiche Historie danach
    }
  });
});
