import { describe, expect, it } from 'vitest';
import { applyPadsTuning, emptyPadsByBank } from '../src/core/sampler/samplerPads';

describe('H1 – applyPadsTuning', () => {
  it('übernimmt nur Regler und behält Pad-Klänge', () => {
    const state = emptyPadsByBank();
    state.A[0] = { ...state.A[0], filled: true } as typeof state.A[0];
    const next = applyPadsTuning(state, { A: [{ pitch: 5, loop: true }], B: [] });
    expect(next.A[0].pitch).toBe(5);
    expect(next.A[0].loop).toBe(true);
    expect(next.A[0].filled).toBe(true);
    expect(next.A[1]).toBe(state.A[1]);
  });

  it('gleicher Stand bleibt referenzgleich (kein Neuzeichnen, kein Echo)', () => {
    const state = emptyPadsByBank();
    expect(applyPadsTuning(state, { A: state.A.map(({ slice, loop, reverse, pitch }) => ({ slice, loop, reverse, pitch })) })).toBe(state);
    expect(applyPadsTuning(state, 'kaputt')).toBe(state);
  });
});
