import { describe, expect, it } from 'vitest';
import {
  armDrop,
  emptyPerformance,
  jumpTo,
  nextCycleBeat,
  saveSnapshot,
  step,
} from '../src/core/drop/performance';

describe('dropMONK Live, Vorbild Neuzeit DROP', () => {
  it('landet den Drop auf dem nächsten Zyklus, nicht dazwischen', () => {
    expect(nextCycleBeat(0, 8)).toBe(32);
    expect(nextCycleBeat(31.9, 8)).toBe(32);
    expect(nextCycleBeat(32, 8)).toBe(64);
  });

  it('Jump blendet, Drop bricht ihn ab und setzt hart', () => {
    let state = emptyPerformance();
    state = saveSnapshot(state, 1, 'A', { cutoff: 0.2, level: 0.4 });
    state = saveSnapshot(state, 2, 'B', { cutoff: 0.9, level: 1 });
    state = { ...state, selectedId: 2 };
    state = jumpTo(state, 0);
    const mid = step(state, 16, { cutoff: 0.2, level: 0.4 });
    expect(mid.jumpLeft).toBeCloseTo(0.5);
    expect(mid.values.cutoff).toBeCloseTo(0.55);
    state = armDrop(mid.state, 16);
    expect(state.jump).toBeNull();
    expect(state.drop?.atBeat).toBe(32);
    const before = step(state, 31, { cutoff: 0.2, level: 0.4 });
    expect(before.fired).toBeNull();
    const at = step(before.state, 32, before.values);
    expect(at.fired?.name).toBe('B');
    expect(at.values.cutoff).toBe(0.9);
    expect(at.dropInBeats).toBeNull();
  });

  it('Repeat plant den nächsten Zyklus nach dem Feuer', () => {
    let state = saveSnapshot(emptyPerformance(), 1, 'Loop', { level: 1 });
    state = armDrop({ ...state, selectedId: 1 }, 0, true);
    const first = step(state, 32, { level: 0 });
    expect(first.fired?.name).toBe('Loop');
    expect(first.state.drop?.atBeat).toBe(64);
  });
});
