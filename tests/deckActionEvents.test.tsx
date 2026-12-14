// @vitest-environment jsdom
/**
 * G4: Der Deck-Listener (useDeckActionEvents) lebt im immer gemounteten
 * MixerDesk – MIDI wirkt unabhängig vom Skin, nur für den Mixer-Halter, und
 * Key Lock wird aus der Session im Player hergestellt.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const state = { playing: false, keyLock: false, duration: 60 };
const deck = {
  hasVoice: () => true, getPosition: vi.fn(() => 2), getState: () => state,
  restoreLoop: vi.fn(), setCuePoint: vi.fn(), setRate: vi.fn(), setHotCue: vi.fn(), setPositionChangeCallback: vi.fn(),
};
const engine = {
  getDeckPlayer: () => deck, getBeatGrid: () => null,
  deckPlay: vi.fn(), deckPause: vi.fn(), deckSetKeyLock: vi.fn((_s: string, on: boolean) => { state.keyLock = on; }),
  deckSetSlipMode: vi.fn(),
  deckSeek: vi.fn(), deckBeatJump: vi.fn(), deckSetRate: vi.fn(), deckStopToCue: vi.fn(),
  triggerEvent: vi.fn(), play: vi.fn(), stop: vi.fn(), bindDeck: vi.fn(), getTransportSeconds: () => 0,
};
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));

const { useDeckActionEvents, freshSide } = await import('../src/components/mixer/DeckControllers');
const { applyMappedParameter } = await import('../src/hooks/useMappingApply');

function setup(disabled: boolean, keyLock = false) {
  const set = vi.fn();
  const s = { ...freshSide('pads', 0), keyLock };
  renderHook(() => useDeckActionEvents({
    side: 'L', s, set, sources: [], tracks: ['channel1'] as never, titles: [{ name: 'T', bpm: 120 }] as never,
    info: {}, onLoad: () => {}, bpm: 120, setBpm: () => {}, playing: false, disabled,
  }));
  return set;
}

beforeEach(() => { vi.clearAllMocks(); state.keyLock = false; state.playing = false; });
afterEach(cleanup);

describe('useDeckActionEvents (MIDI, Pad-Skin angezeigt)', () => {
  it('Halter: MIDI Loop In schreibt den Loop in die Session', () => {
    const set = setup(false);
    act(() => { applyMappedParameter('deck.L.loopIn', 1); });
    expect(set).toHaveBeenCalledWith({ loop: { start: 2, end: 0, on: false } });
  });

  it('Halter: MIDI Play startet das Deck, Key Lock landet in der Session', () => {
    const set = setup(false);
    act(() => { applyMappedParameter('deck.L.play', 1); applyMappedParameter('deck.L.keyLock', 1); });
    expect(engine.deckPlay).toHaveBeenCalledWith('L');
    expect(set).toHaveBeenCalledWith({ keyLock: true });
    expect(engine.deckSetKeyLock).toHaveBeenCalledWith('L', true);
  });

  it('Nicht-Halter: MIDI startet kein Deck und schreibt nichts', () => {
    const set = setup(true);
    act(() => {
      for (const t of ['play', 'keyLock', 'loopIn', 'hotCue', 'beatJumpFwd4', 'quantize', 'tempo']) applyMappedParameter(`deck.L.${t}`, 1);
    });
    expect(set).not.toHaveBeenCalled();
    expect(engine.deckPlay).not.toHaveBeenCalled();
    expect(engine.deckBeatJump).not.toHaveBeenCalled();
    expect(engine.deckSetKeyLock).not.toHaveBeenCalled();
  });

  it('G3 Slip: Halter schaltet per MIDI, Nicht-Halter nicht', () => {
    const set = setup(false);
    act(() => { applyMappedParameter('deck.L.slip', 1); });
    expect(set).toHaveBeenCalledWith({ slip: true });
    expect(engine.deckSetSlipMode).toHaveBeenCalledWith('L', true);
    cleanup();
    vi.clearAllMocks();
    const set2 = setup(true);
    act(() => { applyMappedParameter('deck.L.slip', 1); });
    expect(set2).not.toHaveBeenCalled();
    expect(engine.deckSetSlipMode).not.toHaveBeenCalled();
  });

  it('Key Lock aus der Session wird im Player hergestellt (z. B. nach Halterwechsel)', () => {
    setup(true, true);
    expect(engine.deckSetKeyLock).toHaveBeenCalledWith('L', true);
  });
});
