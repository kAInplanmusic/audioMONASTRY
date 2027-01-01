import { describe, expect, it } from 'vitest';
import {
  applyMacro,
  armDrop,
  emptyPerformance,
  jumpTo,
  djCue,
  launchClip,
  motionAt,
  nextCycleBeat,
  recordPoint,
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

  it('ein Regler trifft bis zu acht Ziele', () => {
    const out = applyMacro(1, [
      { key: 'cutoff', min: 0.2, max: 0.9, curve: 'linear' },
      { key: 'reverb', min: 0, max: 0.5, curve: 'exp' },
    ]);
    expect(out.cutoff).toBeCloseTo(0.9);
    expect(out.reverb).toBeCloseTo(0.5);
    expect(Object.keys(applyMacro(0.5, Array.from({ length: 10 }, (_, i) => ({ key: String(i), min: 0, max: 1, curve: 'linear' as const }))))).toHaveLength(8);
  });

  it('Motion zeichnet einen Punkt und spielt ihn im Zyklus', () => {
    let motion = { samples: [0, 0, 0, 0], loop: true };
    motion = recordPoint(motion, 0.5, 1);
    expect(motionAt(motion, 0.5)).toBeCloseTo(1);
    expect(motionAt(motion, 1.5)).toBeCloseTo(motionAt(motion, 0.5));
  });

  it('Clip startet den Snapshot als Drop auf dem nächsten Zyklus', () => {
    const state = saveSnapshot(emptyPerformance(), 3, 'Break', { level: 0 });
    const next = launchClip(state, { id: 1, name: 'Break', snapshotId: 3 }, 4);
    expect(next.selectedId).toBe(3);
    expect(next.drop?.atBeat).toBe(32);
  });

  it('für den DJ ist Jump sofort, Drop auf dem Phrasenende', () => {
    expect(djCue('jump', 8)).toEqual({ quantizeBeats: 0, fadeBars: 8, label: 'Jump jetzt, 8 Takte' });
    expect(djCue('drop', 8).quantizeBeats).toBe(32);
    expect(djCue('drop', 8).fadeBars).toBe(1);
  });
