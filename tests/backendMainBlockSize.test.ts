import { describe, expect, it } from 'vitest';
import { BackendMainMixer } from '../server/backendMainMixer';
import type { ProcessorSnapshot } from '../server/backendMainProcessors';
import { BACKEND_MAIN_BLOCK_MS_OPTIONS, BACKEND_MAIN_DEFAULT_BLOCK_MS, BACKEND_MAIN_FADE_SAMPLES, backendMainBlockFrames, parseBackendMainBlockMs, type BackendMainBlockMs } from '../server/backendMainBlock';

const on = (parameters: Record<string, unknown>) => ({ active: true, parameters, epoch: 1 });
const full: ProcessorSnapshot = {
  eq: on({ main: { bands: [18, 0, 0, 0, 0, -12, 0, 0, 0, 0, 0, 12] } }), dsp: on({ cutoff: 250, resonance: 0.8, depth: 1, drive: 0.8, oversampling: 1 }),
  effect: on({ wet: 1, feedback: 0.6, rate: 1, depth: 0.8 }), spatial: on({ pan: 0.8, width: 0.3 }),
  mixer: on({ sources: { song: { gain: 0.4, sendEffect: 1, sendSpatial: 1 }, drop: { gain: 0.5 } } }),
  master: on({ gain: 0.8, limiter: { active: true, ceilingDb: -1, truePeak: true } }),
};
const rate = 96000, packet = 960;
const pcm = (track: number, frame: number) => {
  const bytes = new Uint8Array(packet * 6);
  for (let i = 0; i < packet * 2; i++) {
    const v = Math.round(Math.sin((frame * 2 + i) * 0.0021 * (track + 1)) * 3e6 + Math.sin((frame * 2 + i) * 0.37) * 4e4);
    bytes[i * 3] = v & 255; bytes[i * 3 + 1] = (v >> 8) & 255; bytes[i * 3 + 2] = (v >> 16) & 255;
  }
  return bytes;
};
/** 0,6 s Main; Quelle `drop` mit halbem Paketversatz und einer Lücke, die in jedem Raster mitten in einem Block beginnt und endet. */
function render(blockMs: BackendMainBlockMs, snapshot: ProcessorSnapshot): Buffer {
  const mixer = new BackendMainMixer(rate, () => snapshot, { fadeSamples: BACKEND_MAIN_FADE_SAMPLES, reuseOutput: true });
  const frames = backendMainBlockFrames(rate, blockMs), total = rate * 0.6, out: Buffer[] = [];
  let sequence = 0;
  for (let f = 0; f < total; f += packet) {
    mixer.enqueue('song', sequence, f, pcm(0, f));
    const gap = f >= 24000 && f < 26880; // drop fehlt von Frame 24 480 bis 27 360
    if (!gap) mixer.enqueue('drop', sequence, f + 480, pcm(1, f));
    sequence++;
  }
  while (mixer.frame < total) out.push(Buffer.from(mixer.mix(frames).pcm));
  return Buffer.concat(out);
}

describe('TODO 3.3 Backend-Main block size', () => {
  it('validates the configured block size', () => {
    expect(parseBackendMainBlockMs(undefined)).toBe(BACKEND_MAIN_DEFAULT_BLOCK_MS);
    for (const ms of BACKEND_MAIN_BLOCK_MS_OPTIONS) {
      expect(parseBackendMainBlockMs(String(ms))).toBe(ms);
      for (const r of [48000, 96000, 192000]) expect(Number.isInteger(backendMainBlockFrames(r, ms))).toBe(true);
    }
    for (const bad of ['5', '30', '10.5', 'x', '-10', 200]) expect(() => parseBackendMainBlockMs(bad)).toThrow(RangeError);
  });
  const { dsp, ...withoutDsp } = full;
  for (const [name, snapshot] of [['without processors', {}], ['with EQ/FX/spatial/mixer/limiter', withoutDsp]] as const) {
    it(`mixes bit-identically to the 100 ms grid ${name}`, () => {
      const reference = render(100, snapshot);
      for (const ms of [50, 20, 10] as const) expect(render(ms, snapshot).equals(reference)).toBe(true);
    });
  }
  // Dokumentierte Blockgrenzen-Abhängigkeit: DspFilterNode (unveränderte Produktions-DSP) berechnet
  // seine Hüllkurven-Filterkoeffizienten an jedem Blockbeginn neu (sonst nur bei > 0,1 Hz Änderung).
  // Gemessen: DSP allein ≤ 128 LSB PCM24 (≈ −96 dBFS); in der vollen Kette (Drive, FX-Feedback,
  // Limiter) wächst die Abweichung auf ≤ 6842 LSB (≈ −62 dBFS). 50 ms ist hier bitgleich.
  const maxDiff = (a: Buffer, b: Buffer) => { let max = 0; for (let i = 0; i < a.length; i += 3) max = Math.max(max, Math.abs(a.readIntLE(i, 3) - b.readIntLE(i, 3))); return max; };
  it('keeps the envelope-DSP block-boundary deviation within its documented bound', () => {
    const reference = render(100, { dsp }), fullReference = render(100, full);
    for (const ms of [50, 20, 10] as const) {
      expect(maxDiff(render(ms, { dsp }), reference)).toBeLessThanOrEqual(256);
      expect(maxDiff(render(ms, full), fullReference)).toBeLessThanOrEqual(16384);
    }
  });
  it('reuses the output buffer only when asked', () => {
    const reuse = new BackendMainMixer(rate, undefined, { reuseOutput: true }), fresh = new BackendMainMixer(rate);
    expect(reuse.mix(960).pcm).toBe(reuse.mix(960).pcm);
    expect(fresh.mix(960).pcm).not.toBe(fresh.mix(960).pcm);
  });
});
