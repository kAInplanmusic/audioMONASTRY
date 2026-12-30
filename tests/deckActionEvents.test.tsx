// @vitest-environment jsdom
/**
 * G4: Der Deck-Listener (useDeckActionEvents) lebt im immer gemounteten
 * MixerDesk – MIDI wirkt unabhängig vom Skin, nur für den Mixer-Halter, und
 * Key Lock wird aus der Session im Player hergestellt.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { useLayoutEffect } from 'react';
import { renderHook, act, cleanup } from '@testing-library/react';

const state = { playing: false, keyLock: false, duration: 60 };
const deck = {
  hasVoice: () => true, getPosition: vi.fn(() => 2), getState: () => state,
  restoreLoop: vi.fn(), setCuePoint: vi.fn(), setRate: vi.fn(), setHotCue: vi.fn(), setPositionChangeCallback: vi.fn(),
  hotCueHold: vi.fn(), hotCueRelease: vi.fn(), scratchStart: vi.fn(), scratchEnd: vi.fn(), scratchRate: vi.fn(), nudge: vi.fn(),
};
const stateR = { playing: false, keyLock: false, duration: 60 };
const deckR = { ...deck, getState: () => stateR, setPositionChangeCallback: vi.fn() };
const engine = {
  getDeckPlayer: (side?: string) => (side === 'R' ? deckR : deck), getBeatGrid: () => null,
  deckPlay: vi.fn(), deckPause: vi.fn(), deckSetKeyLock: vi.fn((_s: string, on: boolean) => { state.keyLock = on; }),
  deckSetSlipMode: vi.fn(),
  deckSeek: vi.fn(), deckBeatJump: vi.fn(), deckSetRate: vi.fn(), deckStopToCue: vi.fn(),
  triggerEvent: vi.fn(), play: vi.fn(), stop: vi.fn(), bindDeck: vi.fn(), getTransportSeconds: () => 0,
};
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));

const { useDeckActionEvents, freshSide } = await import('../src/components/mixer/DeckControllers');
const { applyMappedParameter } = await import('../src/hooks/useMappingApply');
const { DECK_NOTICE_EVENT } = await import('../src/core/input/shortcuts');

function setup(disabled: boolean, keyLock = false, extra: Record<string, unknown> = {}, props: Record<string, unknown> = {}) {
  const set = vi.fn();
  const s = { ...freshSide('pads', 0), keyLock, ...extra };
  renderHook(() => useDeckActionEvents({
    side: 'L', s, set, titles: [{ name: 'T', bpm: 120 }] as never,
    info: {}, onLoad: () => {}, bpm: 120, setBpm: () => {}, playing: false, disabled, ...props,
  }));
  return set;
}

beforeEach(() => { vi.clearAllMocks(); state.keyLock = false; state.playing = false; stateR.playing = false; });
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

  it('eine Taste direkt nach dem Bildwechsel rechnet mit dem neuen Deck-Stand, nicht mit dem vorigen', () => {
    const set = vi.fn();
    const view = renderHook(({ loop, press }: { loop: { start: number; end: number; on: boolean }; press: boolean }) => {
      useDeckActionEvents({
        side: 'L', s: { ...freshSide('pads', 0), loop }, set, titles: [{ name: 'T', bpm: 120 }] as never,
        info: {}, onLoad: () => {}, bpm: 120, setBpm: () => {}, playing: false, disabled: false,
      });
      // Frühester Zeitpunkt, zu dem das neue Bild steht.
      useLayoutEffect(() => { if (press) applyMappedParameter('deck.L.loopToggle', 1); }, [press]);
    }, { initialProps: { loop: { start: 4, end: 0, on: false }, press: false } });
    view.rerender({ loop: { start: 4, end: 6, on: true }, press: true });
    expect(set).toHaveBeenCalledWith({ loop: { start: 4, end: 6, on: false } });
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

  it('G3: MIDI Hot Cue mit Slip – Note-On hält, Note-Off lässt los (kein Sprung auf A)', () => {
    const set = setup(false, false, { slip: true, cues: [5, 8, -1, -1, -1, -1, -1, -1] });
    act(() => { applyMappedParameter('deck.L.hotCue', 0.2); }); // B
    expect(deck.hotCueHold).toHaveBeenCalledWith(8);
    act(() => { applyMappedParameter('deck.L.hotCue', 0); });
    expect(deck.hotCueRelease).toHaveBeenCalledTimes(1);
    expect(engine.deckSeek).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('Hot Cue ohne Slip: außerhalb des laufenden Loops endet der Loop, innerhalb läuft er weiter', () => {
    const loop = { start: 4, end: 6, on: true };
    const set = setup(false, false, { loop, cues: [5, 8, -1, -1, -1, -1, -1, -1] });
    act(() => { applyMappedParameter('deck.L.hotCue', 0.05); }); // A im Loop
    expect(engine.deckSeek).toHaveBeenLastCalledWith('L', 5);
    expect(set).not.toHaveBeenCalled();
    act(() => { applyMappedParameter('deck.L.hotCue', 0); applyMappedParameter('deck.L.hotCue', 0.2); }); // B dahinter
    expect(deck.restoreLoop).toHaveBeenLastCalledWith({ start: 4, end: 6, enabled: false });
    expect(set).toHaveBeenCalledWith({ loop: { ...loop, on: false } });
    expect(engine.deckSeek).toHaveBeenLastCalledWith('L', 8);
  });

  it('E4/G3: MIDI Jog-Touch scratcht nur im Scratch-Modus, Jog setzt die Rate', () => {
    setup(false, false, { scratch: true });
    act(() => { applyMappedParameter('deck.L.jogTouch', 1); applyMappedParameter('deck.L.jog', 0.75); });
    expect(deck.scratchStart).toHaveBeenCalledTimes(1);
    expect(deck.scratchRate).toHaveBeenCalledWith(1.5);
    act(() => { applyMappedParameter('deck.L.jogTouch', 0); });
    expect(deck.scratchEnd).toHaveBeenCalled();
    cleanup();
    vi.clearAllMocks();
    setup(false);
    act(() => { applyMappedParameter('deck.L.jogTouch', 1); applyMappedParameter('deck.L.jog', 0.75); });
    expect(deck.scratchStart).not.toHaveBeenCalled();
    expect(deck.nudge).toHaveBeenCalledWith(expect.closeTo(0.02, 6));
  });

  it('K3: verweigerte Deck-Aktion meldet einen sichtbaren Hinweis', () => {
    const seen = vi.fn();
    window.addEventListener(DECK_NOTICE_EVENT, seen);
    setup(true);
    act(() => { applyMappedParameter('deck.L.loopIn', 1); applyMappedParameter('deck.L.jogTouch', 1); });
    window.removeEventListener(DECK_NOTICE_EVENT, seen);
    expect(seen).toHaveBeenCalledTimes(2);
    expect(deck.scratchStart).not.toHaveBeenCalled();
  });
});

describe('E3 MASTER-Deck (MIDI deck.L.master, Übergabe)', () => {
  it('Halter: MIDI MASTER setzt Deck L als Master in der Session', () => {
    const setMasterDeck = vi.fn();
    setup(false, false, {}, { masterDeck: null, setMasterDeck });
    act(() => { applyMappedParameter('deck.L.master', 1); applyMappedParameter('deck.L.master', 0); });
    expect(setMasterDeck).toHaveBeenCalledTimes(1);
    expect(setMasterDeck).toHaveBeenCalledWith('L');
  });

  it('Nicht-Halter: MIDI MASTER schreibt nichts und meldet die Sperre', () => {
    const setMasterDeck = vi.fn();
    const notice = vi.fn();
    window.addEventListener(DECK_NOTICE_EVENT, notice);
    setup(true, false, {}, { masterDeck: null, setMasterDeck });
    act(() => { applyMappedParameter('deck.L.master', 1); });
    window.removeEventListener(DECK_NOTICE_EVENT, notice);
    expect(setMasterDeck).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalled();
  });

  it('Master-Deck stoppt, anderes läuft → automatische Übergabe (nur Halter)', () => {
    for (const disabled of [false, true]) {
      vi.clearAllMocks();
      const setMasterDeck = vi.fn();
      setup(disabled, false, {}, { masterDeck: 'L', setMasterDeck });
      const cb = deck.setPositionChangeCallback.mock.calls.at(-1)![0] as () => void;
      state.playing = false; stateR.playing = true;
      act(() => { cb(); });
      if (disabled) expect(setMasterDeck).not.toHaveBeenCalled();
      else expect(setMasterDeck).toHaveBeenCalledWith('R');
    }
  });

  it('kein Wechsel, solange das Master-Deck läuft', () => {
    const setMasterDeck = vi.fn();
    setup(false, false, {}, { masterDeck: 'L', setMasterDeck });
    const cb = deck.setPositionChangeCallback.mock.calls.at(-1)![0] as () => void;
    state.playing = true; stateR.playing = true;
    act(() => { cb(); });
    expect(setMasterDeck).not.toHaveBeenCalled();
  });
});
