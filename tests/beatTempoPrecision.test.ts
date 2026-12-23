import { describe, expect, it } from 'vitest';
import { analyzeBeatGrid } from '../src/audio/beat/BeatDetectionWorker';

/** Kick auf jedem Schlag, Hat auf der Achtel, dazu Rauschen; Schläge liegen auch zwischen Samples. */
function track(bpm: number, seconds: number, sampleRate: number, jitter = 0): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  for (let i = 0; i < out.length; i++) out[i] = rnd() * 0.02;
  const half = 30 / bpm;
  for (let k = 0; k * half < seconds; k++) {
    const at = Math.max(0, k * half + 0.1 + rnd() * 2 * jitter);
    const kick = k % 2 === 0;
    const start = Math.ceil(at * sampleRate);
    for (let i = start; i < Math.min(out.length, start + 0.08 * sampleRate); i++) {
      const t = i / sampleRate - at;
      out[i] += kick ? Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t * 40) : rnd() * 0.5 * Math.exp(-t * 120);
    }
  }
  return out;
}

describe('Tempo-Genauigkeit für SYNC', () => {
  it.each([[120, 48000], [126, 48000], [126, 44100], [127.3, 48000], [94, 48000], [140, 44100]])('%s BPM bei %s Hz: höchstens 10 ms Drift in 5 Minuten', (bpm, sr) => {
    const found = analyzeBeatGrid(track(bpm, 90, sr), sr).bpm;
    expect(Math.abs(found / bpm - 1) * 300_000).toBeLessThan(10);
  });

  it('von Hand gespielt (±12 ms) bleibt das Tempo auf 0,05 % genau', () => {
    const found = analyzeBeatGrid(track(126, 90, 48000, 0.012), 48000).bpm;
    expect(Math.abs(found / 126 - 1)).toBeLessThan(0.0005);
  });

  it('sehr kurze Stücke und Stille bleiben unverändert', () => {
    expect(analyzeBeatGrid(new Float32Array(48000 * 10), 48000).bpm).toBe(0);
    expect(Math.abs(analyzeBeatGrid(track(120, 4, 48000), 48000).bpm - 120)).toBeLessThan(2);
  });
});
