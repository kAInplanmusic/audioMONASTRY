import { expect, it, vi } from 'vitest';
import { WAVE_RATE, beatsBetween, deckWave } from '../src/core/mixer/deckWaveform';

it('trennt Bass und Höhen und rechnet lange Titel in Häppchen fertig', () => {
  vi.useFakeTimers();
  try {
    const sampleRate = 8000, data = new Float32Array(sampleRate * 20);
    for (let i = 0; i < data.length; i++) data[i] = i < data.length / 2 ? 0.8 * Math.sin((2 * Math.PI * 50 * i) / sampleRate) : (i % 2 ? 0.5 : -0.5);
    const src = { length: data.length, sampleRate, getChannelData: () => data as Float32Array<ArrayBuffer> };
    const w = deckWave(src);
    expect(w.done).toBeLessThan(w.columns);
    vi.runAllTimers();
    expect(w.done).toBe(20 * WAVE_RATE);
    expect(w.low[500]).toBeGreaterThan(w.high[500] * 3);
    expect(w.high[1500]).toBeGreaterThan(w.low[1500] * 3);
    expect(deckWave(src)).toBe(w);
  } finally { vi.useRealTimers(); }
});

it('Beat-Linien: Taktanfang jede vierte, ohne Tempo keine', () => {
  const b = beatsBetween(120, 0.25, 0, 4.3);
  expect(b.map((x) => x.at)).toEqual([0.25, 0.75, 1.25, 1.75, 2.25, 2.75, 3.25, 3.75, 4.25]);
  expect(b.filter((x) => x.bar).map((x) => x.at)).toEqual([0.25, 2.25, 4.25]);
  expect(beatsBetween(0, 0, 0, 4)).toEqual([]);
});
