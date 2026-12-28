import { describe, expect, it } from 'vitest';
import { autoLoop, beatAtOrBefore, loopAfterJump, loopIn, loopOut, quantizeToBeat, reloopExit, sameLoop, sanitizeLoop } from '../src/core/mixer/deckLoops';
import { DeckPlayer } from '../src/core/mixer/deckPlayer';

const clock = { bpm: 120, firstBeatSec: 0.1 }; // Beat = 0,5 s

describe('deckLoops', () => {
  it('Loop In/Out setzt Bereich und schaltet ein', () => {
    const a = loopIn(null, 2);
    expect(a).toEqual({ start: 2, end: 0, on: false });
    expect(loopOut(a, 1.5)).toBe(a); // Ende vor Anfang: unverändert
    const b = loopOut(a, 4);
    expect(b).toEqual({ start: 2, end: 4, on: true });
    expect(loopIn(b, 3)).toEqual({ start: 3, end: 4, on: false });
    expect(loopIn(b, 5)).toEqual({ start: 5, end: 0, on: false });
    expect(loopOut(null, 3)).toBeNull();
  });

  it('Reloop/Exit wechselt und springt beim Einschalten zum Anfang', () => {
    const on = { start: 2, end: 4, on: true };
    expect(reloopExit(on)).toEqual({ loop: { ...on, on: false }, seekTo: null });
    expect(reloopExit({ ...on, on: false })).toEqual({ loop: on, seekTo: 2 });
    expect(reloopExit({ start: 2, end: 0, on: false }).seekTo).toBeNull();
    expect(reloopExit(null)).toEqual({ loop: null, seekTo: null });
  });

  it('Auto-Loop beginnt am letzten Beat und nutzt die Deck-BPM', () => {
    expect(beatAtOrBefore(1.35, clock)).toBeCloseTo(1.1);
    expect(beatAtOrBefore(1.1, clock)).toBeCloseTo(1.1);
    const l = autoLoop(1.35, 4, clock, 100)!;
    expect(l.start).toBeCloseTo(1.1);
    expect(l.end).toBeCloseTo(3.1);
    expect(l.on).toBe(true);
    for (const n of [1, 2, 8, 16]) expect(autoLoop(1.35, n, clock, 100)!.end - 1.1).toBeCloseTo(n * 0.5);
    expect(autoLoop(99, 16, clock, 100)).toBeNull(); // über Titelende
    expect(autoLoop(1, 4, { bpm: 0, firstBeatSec: 0 }, 100)).toBeNull();
  });

  it('Quantisieren auf den nächsten Beat', () => {
    expect(quantizeToBeat(1.3, clock)).toBeCloseTo(1.1);
    expect(quantizeToBeat(1.4, clock)).toBeCloseTo(1.6);
    expect(quantizeToBeat(0.01, clock)).toBeCloseTo(0.1);
    expect(quantizeToBeat(1.3, { bpm: 0, firstBeatSec: 0 })).toBe(1.3);
  });

  it('sanitizeLoop verwirft Ungültiges, sameLoop vergleicht tolerant', () => {
    expect(sanitizeLoop({ start: 1, end: 2, on: true })).toEqual({ start: 1, end: 2, on: true });
    expect(sanitizeLoop({ start: 1, end: 0, on: true })).toEqual({ start: 1, end: 0, on: false });
    expect(sanitizeLoop({ start: 2, end: 1, on: true })).toBeNull();
    expect(sanitizeLoop({ start: NaN, end: 1, on: true })).toBeNull();
    expect(sanitizeLoop('x')).toBeNull();
    expect(sanitizeLoop(null)).toBeNull();
    expect(sameLoop(null, null)).toBe(true);
    expect(sameLoop({ start: 1, end: 2, on: true }, { start: 1.00001, end: 2, on: true })).toBe(true);
    expect(sameLoop({ start: 1, end: 2, on: true }, { start: 1, end: 2, on: false })).toBe(false);
  });

  it('DeckPlayer.restoreLoop übernimmt den Session-Loop', () => {
    const d = new DeckPlayer('L');
    d.restoreLoop({ start: 1, end: 3, enabled: true });
    expect(d.getState().currentLoop).toEqual({ start: 1, end: 3, enabled: true });
    d.restoreLoop({ start: 1, end: 0, enabled: true });
    expect(d.getState().currentLoop?.enabled).toBe(false);
    d.restoreLoop(null);
    expect(d.getState().currentLoop).toBeNull();
  });
});

describe('Hot Cue und laufender Loop', () => {
  const on = { start: 2, end: 4, on: true };
  it('Ziel außerhalb: Loop endet und bleibt für Reloop erhalten', () => {
    expect(loopAfterJump(on, 1.9)).toEqual({ ...on, on: false });
    expect(loopAfterJump(on, 4)).toEqual({ ...on, on: false });
  });
  it('Ziel innerhalb, Loop aus oder keiner: unverändert', () => {
    expect(loopAfterJump(on, 2)).toBe(on);
    expect(loopAfterJump(on, 3.9)).toBe(on);
    const off = { ...on, on: false };
    expect(loopAfterJump(off, 9)).toBe(off);
    expect(loopAfterJump(null, 9)).toBeNull();
  });
});
