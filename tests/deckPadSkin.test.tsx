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
  hotCueHold: vi.fn(), hotCueRelease: vi.fn(),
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

function props(disabled = false, extra: Record<string, unknown> = {}) {
  return {
    side: 'L' as const, s: { ...freshSide('pads', 1), ...extra }, set: vi.fn(), setBpm: vi.fn(), sources: [], names: Array(8).fill('Titel'), tracks: ['channel1', 'channel2'] as never,
    titles: [null, { name: 'T', bpm: 120 }] as never, info: {}, onLoad: () => {}, bpm: 120, playing: false, disabled,
  };
}

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe('Pad-Skin Deck-Steuerung', () => {
  it('Tempo-Fader stellt die Deck-Rate, nicht die globale BPM', () => {
    const p = props();
    render(<DeckController {...p} />);
    fireEvent.change(screen.getByLabelText('Tempo-Fader ±8 %'), { target: { value: '0.1' } });
    expect(p.set).toHaveBeenCalledWith({ pitch: expect.closeTo(0.1, 5) });
    expect(engine.deckSetRate).toHaveBeenCalledWith('L', expect.closeTo(1.008, 5));
    expect(p.setBpm).not.toHaveBeenCalled();
  });

  it('Pad-Regler 1–6 = Kanalzug (Trim, Hi, Mid, Low, Color, FX) über den Pult-Stand, nie die Deck-Rate', () => {
    const patchChannelStrip = vi.fn();
    const p = { ...props(), channelStrip: { trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0 }, patchChannelStrip };
    render(<DeckController {...p} />);
    const knobs = ['Trim', 'EQ Höhen', 'EQ Mitten', 'EQ Bässe', 'Color/Filter', 'FX-Send'];
    knobs.forEach((name, i) => {
      const el = screen.getByRole('slider', { name: new RegExp(`^Regler ${i + 1}: ${name}`) });
      fireEvent.keyDown(el, { key: 'ArrowUp' });
    });
    const fields = patchChannelStrip.mock.calls.map(([patch]) => Object.keys(patch)[0]);
    expect(fields).toEqual(['trim', 'hi', 'mid', 'low', 'filter', 'send']);
    expect(engine.deckSetRate).not.toHaveBeenCalled();
    expect(p.set).not.toHaveBeenCalled();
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
    fireEvent.change(screen.getByLabelText('Tempo-Fader ±8 %'), { target: { value: '0.1' } });
    const patchChannelStrip = vi.fn();
    cleanup();
    render(<DeckController {...p} channelStrip={{ hi: 0 }} patchChannelStrip={patchChannelStrip} />);
    fireEvent.keyDown(screen.getByRole('slider', { name: /^Regler 2: EQ Höhen/ }), { key: 'ArrowUp' });
    expect(patchChannelStrip).not.toHaveBeenCalled();
    expect(p.set).not.toHaveBeenCalled();
    expect(engine.deckSetRate).not.toHaveBeenCalled();
  });

  it('Deck wird nach dem Laden auch im Pad-Skin an den Kanal gebunden', () => {
    const p = props();
    renderHook(() => useDeckActionEvents(p));
    expect(engine.bindDeck).toHaveBeenCalledWith('L', 'channel2');
  });

  it('G1: Halbieren/Verdoppeln und gespeicherte Loops im Pad-Skin', () => {
    const loop = { start: 2, end: 4, on: true };
    const p = props(false, { loop, saved: [{ start: 10, end: 12 }] });
    render(<DeckController {...p} />);
    fireEvent.click(screen.getByTitle('Loop halbieren (min. 1/32 Beat)'));
    expect(p.set).toHaveBeenCalledWith({ loop: { start: 2, end: 3, on: true } });
    fireEvent.click(screen.getByTitle('Loop verdoppeln (bis Titelende)'));
    expect(p.set).toHaveBeenCalledWith({ loop: { start: 2, end: 6, on: true } });
    fireEvent.click(screen.getByTitle('Aktuellen Loop speichern'));
    expect(p.set).toHaveBeenCalledWith({ saved: [{ start: 10, end: 12 }, { start: 2, end: 4 }] });
    fireEvent.click(screen.getByText('L1'));
    expect(p.set).toHaveBeenCalledWith({ loop: expect.objectContaining({ start: 10, end: 12 }) });
    expect(engine.deckSeek).toHaveBeenCalledWith('L', 10);
  });

  it('G3: Hot-Cue-Pad mit Slip – halten und loslassen', () => {
    const p = props(false, { slip: true, cues: [7, -1, -1, -1, -1, -1, -1, -1] });
    render(<DeckController {...p} />);
    const pad = screen.getByTitle('Hot Cue A anspielen (Doppelklick: löschen)');
    fireEvent.pointerDown(pad);
    expect(deck.hotCueHold).toHaveBeenCalledWith(7);
    fireEvent.pointerUp(pad);
    expect(deck.hotCueRelease).toHaveBeenCalledTimes(1);
  });

  it('Nicht-Halter: Pad-Loop-Tasten ändern nichts', () => {
    const p = props(true, { loop: { start: 2, end: 4, on: true }, saved: [{ start: 10, end: 12 }] });
    render(<DeckController {...p} />);
    fireEvent.click(screen.getByTitle('Loop halbieren (min. 1/32 Beat)'));
    fireEvent.click(screen.getByText('L1'));
    expect(p.set).not.toHaveBeenCalled();
  });
});
