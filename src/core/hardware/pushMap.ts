/**
 * Ableton Push → dropMONK Live.
 * User-Mode: 8×8 Pads ab Note 36. Untere Reihe startet Clips,
 * darüber speichert, oben links Jump, oben rechts Drop.
 */

export const PUSH_PAD_ORIGIN = 36;

export type PushAction =
  | { kind: 'clip'; id: number }
  | { kind: 'save'; id: number }
  | { kind: 'jump' }
  | { kind: 'drop' }
  | { kind: 'cycle'; bars: 1 | 2 | 4 | 8 | 16 };

const CYCLE = [1, 2, 4, 8, 16] as const;

export function pushPad(note: number): { row: number; col: number } | null {
  const index = note - PUSH_PAD_ORIGIN;
  if (index < 0 || index > 63) return null;
  return { row: Math.floor(index / 8), col: index % 8 };
}

/** Note-On mit Velocity > 0. Note-Off und Velocity 0 sind kein Auslöser. */
export function pushAction(note: number, velocity: number): PushAction | null {
  if (velocity <= 0) return null;
  const pad = pushPad(note);
  if (!pad) return null;
  if (pad.row === 0) return { kind: 'clip', id: pad.col + 1 };
  if (pad.row === 1) return { kind: 'save', id: pad.col + 1 };
  if (pad.row === 7 && pad.col === 0) return { kind: 'jump' };
  if (pad.row === 7 && pad.col === 7) return { kind: 'drop' };
  if (pad.row === 7 && pad.col >= 1 && pad.col <= 5) return { kind: 'cycle', bars: CYCLE[pad.col - 1] };
  return null;
}
