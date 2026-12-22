// @vitest-environment jsdom
/**
 * D4: Der neue Halter stellt alle Deck-Felder aus der Session im Player her
 * (Session-Weg: deckSessionD4.test.ts).
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';

const state = { playing: false, keyLock: false, slipMode: false, rate: 1, currentLoop: null, duration: 60 };
const deck = {
  hasVoice: () => true, getPosition: () => 0, getState: () => state,
  restoreLoop: vi.fn(), setCuePoint: vi.fn(), setRate: vi.fn(), setHotCue: vi.fn(), setPositionChangeCallback: vi.fn(),
};
const engine = {
  getDeckPlayer: () => deck, getBeatGrid: () => null, bindDeck: vi.fn(),
  deckSetKeyLock: vi.fn(), deckSetSlipMode: vi.fn(), getTransportSeconds: () => 0,
};
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));

const { useDeckActionEvents, freshSide } = await import('../src/components/mixer/DeckControllers');
const { rateFromPitch } = await import('../src/core/mixer/deckTempo');

afterEach(cleanup);

describe('D4 Halterwechsel: Player aus der Session', () => {
  it('stellt Cue, Hot Cues, Loop, Rate, Slip und Key Lock her', () => {
    const left = {
      ...freshSide('cdj', 1),
      cue: 12.5, cues: [1, -1, 3.25, -1, -1, -1, -1, 40], pitch: 0.5,
      loop: { start: 4, end: 6, on: true }, saved: [{ start: 8, end: 10 }], quant: true, slip: true, keyLock: true,
    };
    renderHook(() => useDeckActionEvents({
      side: 'L', s: left, set: () => {}, sources: [], names: Array(8).fill('Titel'), tracks: Array(8).fill('channel1') as never,
      titles: Array(8).fill({ name: 'T', bpm: 120 }) as never, info: {}, onLoad: () => {}, bpm: 120, setBpm: () => {},
      playing: false, disabled: false, masterDeck: 'R',
    }));
    expect(deck.setRate).toHaveBeenCalledWith(rateFromPitch(0.5));
    expect(deck.setCuePoint).toHaveBeenCalledWith(12.5);
    expect(deck.setHotCue).toHaveBeenCalledWith(0, 1, false);
    expect(deck.setHotCue).toHaveBeenCalledWith(2, 3.25, false);
    expect(deck.setHotCue).toHaveBeenCalledWith(7, 40, false);
    expect(deck.restoreLoop).toHaveBeenCalledWith({ start: 4, end: 6, enabled: true });
    expect(engine.deckSetSlipMode).toHaveBeenCalledWith('L', true);
    expect(engine.deckSetKeyLock).toHaveBeenCalledWith('L', true);
  });
});
