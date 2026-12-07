import { describe, it, expect, vi } from 'vitest';
import { DeckPlayer } from '../src/core/mixer/deckPlayer';

describe('DeckPlayer Nudge', () => {
  it('temporarily adjusts rate and restores on zero offset', () => {
    const player = new DeckPlayer('L');
    player.setRate(1.0);
    expect(player.getState().rate).toBe(1.0);

    // Apply nudge +10%
    player.nudge(0.1);
    expect(player.getState().rate).toBeCloseTo(1.1);

    // Release nudge (offset 0)
    player.nudge(0);
    expect(player.getState().rate).toBeCloseTo(1.0);
  });
});
