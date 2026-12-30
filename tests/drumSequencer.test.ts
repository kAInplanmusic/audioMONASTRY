import { expect, it, vi } from 'vitest';
import { DrumHost } from '../src/audio/drumHost';
import { buildDrumSequence, drumPattern, type DrumSequenceInput } from '../src/core/sampler/drumSequence';
import { DRUM_KITS } from '../src/data/drumKits';

const kit = DRUM_KITS[0].id, sound = DRUM_KITS[0].sounds[0].id;
const row = (n: number, ...on: number[]) => Array.from({ length: n }, (_, i) => on.includes(i));
const base: DrumSequenceInput = { kit, patterns: {}, stepSamples: {}, bank: 'A', chain: false, stepCount: 16, flam: false, roll: false };

it('CHAIN: erst Bank A, dann Bank B, je mit voller Schrittzahl', () => {
  const patterns = { [`A:${kit}:${sound}`]: row(32, 17), [`B:${kit}:${sound}`]: row(32, 0) };
  const steps = buildDrumSequence({ ...base, patterns, chain: true, stepCount: 32 }).steps;
  expect(steps).toHaveLength(64);
  expect(steps.flatMap((h, i) => (h.length ? [i] : []))).toEqual([17, 32]);
});

it('Flam und Roll sind Nachschläge im Audio-Takt', () => {
  const seq = buildDrumSequence({ ...base, patterns: { [`A:${kit}:${sound}`]: row(16, 0) }, flam: true, roll: true });
  expect(drumPattern(seq)[0].map((h) => [h.gain, h.delaySec])).toEqual([[1, 0], [0.6, 0.03], [0.5, 0.04], [0.5, 0.08]]);
});

it('lädt alle Klänge vorab, schickt nur Änderungen und nach einem Neuaufbau alles noch einmal', async () => {
  let play = true;
  const pool = new Set<string>(), clip = { data: new Float32Array(4), sampleRate: 48000 };
  const deps = { canPlay: () => play, connect: async () => true, post: vi.fn(), has: (id: string) => pool.has(id), load: vi.fn((id: string) => { pool.add(id); }), kitSound: vi.fn(async () => clip), sample: vi.fn(async () => clip) };
  const host = new DrumHost(deps);
  const key = `A:${kit}:${sound}`, own = { id: 's', name: 'x', category: 'highs', type: 'Clap', url: 'blob:x' } as never;
  const seq = buildDrumSequence({ ...base, patterns: { [key]: row(16, 2) }, stepSamples: { [key]: { 2: own } } });
  host.set(seq);
  await vi.waitFor(() => expect(pool.size).toBe(DRUM_KITS[0].sounds.length + 1));
  expect(deps.post).toHaveBeenCalledTimes(1);
  host.refresh();
  await Promise.resolve(); await Promise.resolve();
  expect(deps.post).toHaveBeenCalledTimes(1);
  pool.clear();
  host.resend();
  await vi.waitFor(() => expect(pool.size).toBe(DRUM_KITS[0].sounds.length + 1));
  expect(deps.post).toHaveBeenCalledTimes(2);
  play = false;
  host.refresh();
  expect(deps.post).toHaveBeenLastCalledWith(null);
});
