// @vitest-environment jsdom
/**
 * D1/E2/E3/G1/G2 im Pad-Skin: Pitch stellt nur die Deck-Rate (nie die
 * globale BPM), Hot-Cue-Pads schreiben die Session, und das Deck wird
 * unabhängig vom Skin an den Kanal gebunden (useDeckActionEvents).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, fireEvent, screen, cleanup } from '@testing-library/react';

const state = { playing: false, keyLock: false, duration: 60, rate: 1, currentLoop: null };
const deck = {
  hasVoice: () => true, getPosition: vi.fn(() => 3), getState: () => state,
  restoreLoop: vi.fn(), setCuePoint: vi.fn(), setRate: vi.fn(), setHotCue: vi.fn(), setPositionChangeCallback: vi.fn(), nudge: vi.fn(),
};
const engine = {
  getDeckPlayer: () => deck, getBeatGrid: () => null, getTransportSeconds: () => 0,
  deckPlay: vi.fn(), deckPause: vi.fn(), deckSetKeyLock: vi.fn(), deckSeek: vi.fn(), deckBeatJump: vi.fn(),
  deckSetRate: vi.fn(), deckStopToCue: vi.fn(), triggerEvent: vi.fn(), play: vi.fn(), stop: vi.fn(),
  bindDeck: vi.fn(), setChannelFilter: vi.fn(), setStep: vi.fn(),
};
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { isMainOutOwner: true } }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => [] }));
vi.mock('../src/core/audio/mainLevel', () => ({ readMainLevel: () => ({ raw: 0 }) }));

const { DeckController, useDeckActionEvents, freshSide } = await import('../src/components/mixer/DeckControllers');

function props(disabled = false) {
  return {
    side: 'L' as const, s: freshSide('pads', 1), set: vi.fn(), setBpm: vi.fn(), sources: [], tracks: ['channel1', 'channel2'] as never,
    titles: [null, { name: 'T', bpm: 120 }] as never, info: {}, onLoad: () => {}, bpm: 120, playing: false, disabled,
  };
}

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe('Pad-Skin Deck-Steuerung', () => {
  it('Pitch-Regler stellt die Deck-Rate, nicht die globale BPM', () => {
    const p = props();
    render(<DeckController {...p} />);
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Pitch: Deck-Tempo ±8 %' }), { key: 'ArrowUp' });
    expect(p.set).toHaveBeenCalledWith({ pitch: expect.closeTo(0.1, 5) });
    expect(engine.deckSetRate).toHaveBeenCalledWith('L', expect.closeTo(1.008, 5));
    expect(p.setBpm).not.toHaveBeenCalled();
  });

  it('Hot-Cue-Pad setzt den Cue in der Session', () => {
    const p = props();
    render(<DeckController {...p} />);
    fireEvent.click(screen.getByTitle('Hot Cue A setzen'));
    expect(p.set).toHaveBeenCalledWith({ cues: [3, -1, -1, -1, -1, -1, -1, -1] });
  });

  it('Nicht-Halter: Pads ändern weder Session noch Deck', () => {
    const p = props(true);
    render(<DeckController {...p} />);
    fireEvent.click(screen.getByTitle('Hot Cue A setzen'));
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Pitch: Deck-Tempo ±8 %' }), { key: 'ArrowUp' });
    expect(p.set).not.toHaveBeenCalled();
    expect(engine.deckSetRate).not.toHaveBeenCalled();
  });

  it('Deck wird nach dem Laden auch im Pad-Skin an den Kanal gebunden', () => {
    const p = props();
    renderHook(() => useDeckActionEvents(p));
    expect(engine.bindDeck).toHaveBeenCalledWith('L', 'channel2');
  });
});
