import { describe, expect, it } from 'vitest';
import { pushAction, pushPad } from '../src/core/hardware/pushMap';

describe('Ableton Push → dropMONK', () => {
  it('untere Reihe startet Clips 1–8', () => {
    expect(pushPad(36)).toEqual({ row: 0, col: 0 });
    expect(pushAction(36, 100)).toEqual({ kind: 'clip', id: 1 });
    expect(pushAction(43, 80)).toEqual({ kind: 'clip', id: 8 });
  });

  it('darüber speichert, oben Jump und Drop, Note-Off zählt nicht', () => {
    expect(pushAction(44, 90)).toEqual({ kind: 'save', id: 1 });
    expect(pushAction(92, 127)).toEqual({ kind: 'jump' });
    expect(pushAction(99, 127)).toEqual({ kind: 'drop' });
    expect(pushAction(93, 100)).toEqual({ kind: 'cycle', bars: 1 });
    expect(pushAction(36, 0)).toBeNull();
  });
});
