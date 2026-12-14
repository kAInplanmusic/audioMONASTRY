import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { encodeMainFlacBlock } from '../server/backendMainFlac';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

function decode(flac: Buffer): Buffer {
  const out = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 's24le', '-acodec', 'pcm_s24le', 'pipe:1'], { input: flac, maxBuffer: 64 * 1024 * 1024 });
  expect(out.status).toBe(0);
  return out.stdout;
}

function signal(frames: number, kind: string, seed = 1): Buffer {
  const pcm = Buffer.alloc(frames * 6); let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) >>> 0; return s / 2 ** 32; };
  for (let i = 0; i < frames * 2; i++) {
    let v = 0;
    if (kind === 'noise') v = Math.floor(rnd() * 16777216) - 8388608;
    else if (kind === 'sine') v = Math.round(Math.sin(i * 0.013) * 8388607 * 0.9) + Math.floor(rnd() * 64) - 32;
    else if (kind === 'extremes') v = i % 3 === 0 ? 8388607 : i % 3 === 1 ? -8388608 : 0;
    else if (kind === 'sparse') v = i % 977 === 0 ? 8388607 : 0;
    pcm.writeIntLE(v, i * 3, 3);
  }
  return pcm;
}

describe.skipIf(!hasFfmpeg)('in-process Main FLAC encoder', () => {
  it.each([48000, 96000, 192000] as const)('decodes bit-exactly to PCM24 for full blocks at %i Hz', rate => {
    for (const kind of ['noise', 'sine', 'silence', 'extremes', 'sparse']) {
      const pcm = signal(rate / 10, kind, rate);
      const flac = encodeMainFlacBlock(pcm, rate);
      expect(flac.subarray(0, 4).toString()).toBe('fLaC');
      expect(decode(flac).equals(pcm)).toBe(true);
    }
  });
  it('handles short and odd-sized blocks', () => {
    for (const frames of [1, 2, 3, 5, 17, 1000, 4097]) {
      const pcm = signal(frames, 'sine', frames);
      expect(decode(encodeMainFlacBlock(pcm, 96000)).equals(pcm)).toBe(true);
    }
  });
  it('rejects invalid input like before', () => {
    expect(() => encodeMainFlacBlock(Buffer.alloc(5), 96000)).toThrow();
    expect(() => encodeMainFlacBlock(Buffer.alloc(0), 96000)).toThrow();
  });
});
