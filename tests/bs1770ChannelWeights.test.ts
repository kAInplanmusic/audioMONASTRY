import { describe, expect, it } from 'vitest';

import { bs1770ChannelWeight } from '../src/core/dsp/kWeighting';
import { MasterPluginAdapter } from '../src/plugins/adapters/MasterPluginAdapter';

const sr = 48000;
const amp = Math.pow(10, -20 / 20); // 1 kHz, −20 dBFS Spitze → −23,0 LUFS je Kanal (G=1)

function sine(n: number): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * 1000 * i) / sr);
  return x;
}

function measure(active: boolean[]): number {
  const a = new MasterPluginAdapter();
  a.restore({ pluginId: 'master', state: 'PRO', parameters: { limiter_threshold: 0 } });
  const n = sr * 5;
  const chans = active.map((on) => (on ? sine(n) : new Float32Array(n)));
  for (let off = 0; off < n; off += 128) {
    a.process({ channels: chans.map((c) => c.subarray(off, off + 128)), sampleRate: sr, timestamp: 0, frameCount: 128 });
  }
  return a.integratedLufs;
}

describe('BS.1770 Kanalgewichte G_i (Tech-3341-artige Sinus-Referenzen)', () => {
  it('Gewichtstabelle: Mono/Stereo 1, 5.1 L/R/C 1, LFE 0, Ls/Rs 1,41', () => {
    expect([0, 1].map((i) => bs1770ChannelWeight(i, 2))).toEqual([1, 1]);
    expect([0, 1, 2, 3, 4, 5].map((i) => bs1770ChannelWeight(i, 6))).toEqual([1, 1, 1, 0, 1.41, 1.41]);
    expect([0, 1, 2, 3, 4].map((i) => bs1770ChannelWeight(i, 5))).toEqual([1, 1, 1, 1.41, 1.41]);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((i) => bs1770ChannelWeight(i, 8))).toEqual([1, 1, 1, 0, 1, 1, 1.41, 1.41]);
  });

  it('Stereo unverändert: beide Kanäle → −23 + 3,01 LUFS', () => {
    expect(measure([true, true])).toBeCloseTo(-23 + 10 * Math.log10(2), 1);
  });

  it('5.1 alle Kanäle inkl. LFE: LFE ausgeschlossen, Ls/Rs mit 1,41', () => {
    expect(measure([true, true, true, true, true, true])).toBeCloseTo(-23 + 10 * Math.log10(3 + 2 * 1.41), 1);
  });

  it('5.1 nur LFE: keine Lautheit (−Infinity)', () => {
    expect(measure([false, false, false, true, false, false])).toBe(-Infinity);
  });

  it('5.1 nur Ls: −23 + 10·log10(1,41) ≈ −21,51 LUFS', () => {
    expect(measure([false, false, false, false, true, false])).toBeCloseTo(-23 + 10 * Math.log10(1.41), 1);
  });
});
