/**
 * G1/G2/G4: MIDI- und Tastatur-Deckaktionen laufen über die halter-geprüften
 * Handler (core/mixer/deckActions.ts) und schreiben so in die Mixer-Session.
 */
import { describe, expect, it, vi } from 'vitest';
import { runDeckAction, type DeckActionHandlers } from '../src/core/mixer/deckActions';
import { loopIn, loopOut, type SessionLoop } from '../src/core/mixer/deckLoops';

/** Nachbau des CDJ-Skin-Pfads: Handler schreiben über `set` in die Session. */
function deck(position: number) {
  const session: { loop: SessionLoop | null; quant: boolean } = { loop: null, quant: false };
  const set = vi.fn((patch: Partial<typeof session>) => Object.assign(session, patch));
  const h: DeckActionHandlers = {
    hotCue: vi.fn(), reloop: vi.fn(), loopHalve: vi.fn(), loopDouble: vi.fn(), cue: vi.fn(), beatJump: vi.fn(), tempo: vi.fn(), playPause: vi.fn(), keyLock: vi.fn(), slip: vi.fn(), master: vi.fn(), jogTouch: vi.fn(), jog: vi.fn(),
    loopIn: () => set({ loop: loopIn(session.loop, position) }),
    loopOut: () => { if (session.loop) set({ loop: loopOut(session.loop, position) }); },
    toggleQuantize: () => set({ quant: !session.quant }),
  };
  return { session, set, h, move: (p: number) => { position = p; } };
}

describe('runDeckAction', () => {
  it('MIDI Loop In/Out schreibt den Loop über den Handler in die Session', () => {
    const d = deck(2);
    expect(runDeckAction({ kind: 'loopIn', side: 'L' }, 'L', false, d.h)).toBe(true);
    d.move(4);
    expect(runDeckAction({ kind: 'loopOut', side: 'L' }, 'L', false, d.h)).toBe(true);
    expect(d.set).toHaveBeenCalledTimes(2);
    expect(d.session.loop).toMatchObject({ start: 2, end: 4, on: true });
  });

  it('Nicht-Halter (disabled) bewirkt nichts', () => {
    const d = deck(2);
    for (const a of [
      { kind: 'loopIn', side: 'L' }, { kind: 'loopOut', side: 'L' }, { kind: 'hotCue', side: 'L', index: 0 },
      { kind: 'beatJump', side: 'L', beats: 4 }, { kind: 'quantize', side: 'L' }, { kind: 'cue', side: 'L', event: 'down' },
      { kind: 'tempo', side: 'L', pitch: 0.5 }, { kind: 'play', side: 'L' }, { kind: 'keyLock', side: 'L', on: true },
    ] as const) expect(runDeckAction(a, 'L', true, d.h)).toBe(false);
    expect(d.set).not.toHaveBeenCalled();
    expect(d.h.hotCue).not.toHaveBeenCalled();
    expect(d.h.beatJump).not.toHaveBeenCalled();
    expect(d.h.playPause).not.toHaveBeenCalled();
    expect(d.h.keyLock).not.toHaveBeenCalled();
  });

  it('Play und Key Lock laufen für den Halter über die Handler', () => {
    const d = deck(0);
    expect(runDeckAction({ kind: 'play', side: 'L' }, 'L', false, d.h)).toBe(true);
    expect(runDeckAction({ kind: 'keyLock', side: 'L', on: true }, 'L', false, d.h)).toBe(true);
    expect(d.h.playPause).toHaveBeenCalledTimes(1);
    expect(d.h.keyLock).toHaveBeenCalledWith(true);
  });

  it('Andere Deckseite wird ignoriert', () => {
    const d = deck(2);
    expect(runDeckAction({ kind: 'loopIn', side: 'R' }, 'L', false, d.h)).toBe(false);
    expect(d.set).not.toHaveBeenCalled();
  });

  it('Beat Jump, Quantisieren, CUE und Tempo werden weitergegeben', () => {
    const d = deck(0);
    runDeckAction({ kind: 'beatJump', side: 'R', beats: -16 }, 'R', false, d.h);
    expect(d.h.beatJump).toHaveBeenCalledWith(-16);
    expect(runDeckAction({ kind: 'beatJump', side: 'R', beats: Number.NaN }, 'R', false, d.h)).toBe(false);
    runDeckAction({ kind: 'quantize', side: 'R' }, 'R', false, d.h);
    expect(d.session.quant).toBe(true);
    runDeckAction({ kind: 'cue', side: 'R', event: 'up' }, 'R', false, d.h);
    expect(d.h.cue).toHaveBeenCalledWith('up');
    runDeckAction({ kind: 'tempo', side: 'R', pitch: 3 }, 'R', false, d.h);
    expect(d.h.tempo).toHaveBeenCalledWith(1);
  });

  it('G3: Hot Cue drücken/loslassen und Jog-Ziele gehen an die Handler, nicht für Nicht-Halter', () => {
    const d = deck(0);
    expect(runDeckAction({ kind: 'hotCue', side: 'L', index: 2, event: 'down' }, 'L', false, d.h)).toBe(true);
    expect(runDeckAction({ kind: 'hotCue', side: 'L', index: 0, event: 'up' }, 'L', false, d.h)).toBe(true);
    expect(d.h.hotCue).toHaveBeenNthCalledWith(1, 2, 'down');
    expect(d.h.hotCue).toHaveBeenNthCalledWith(2, 0, 'up');
    expect(runDeckAction({ kind: 'hotCue', side: 'L', index: 9 }, 'L', false, d.h)).toBe(false);
    expect(runDeckAction({ kind: 'jogTouch', side: 'L', on: true }, 'L', false, d.h)).toBe(true);
    expect(runDeckAction({ kind: 'jog', side: 'L', value: 2 }, 'L', false, d.h)).toBe(true);
    expect(d.h.jogTouch).toHaveBeenCalledWith(true);
    expect(d.h.jog).toHaveBeenCalledWith(1);
    expect(runDeckAction({ kind: 'jogTouch', side: 'L', on: true }, 'L', true, d.h)).toBe(false);
    expect(runDeckAction({ kind: 'hotCue', side: 'L', index: 0, event: 'up' }, 'L', true, d.h)).toBe(false);
    expect(d.h.jogTouch).toHaveBeenCalledTimes(1);
  });
});
