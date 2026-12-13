/**
 * DeckPlayer (TODO 2.5 Paket D/E/G): Transport-Mathematik gegen einen
 * Fake-AudioContext. Deckt die Fehler ab, die eine Simulation am 2026-12-13
 * gefunden hat:
 *  - play()/seek() setzten playbackRate immer auf 1.0 (Tempo-Fader wirkungslos),
 *  - seek() während der Wiedergabe stoppte die alte Quelle nicht (Stapeln),
 *  - die Positionsanzeige zählte den Startpunkt doppelt,
 *  - Loops liefen über einen 50-ms-Timer und stapelten pro Umlauf eine Quelle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeckPlayer } from '../src/core/mixer/deckPlayer';

let now = 0;
const active = new Set<FakeSource>();

class FakeSource {
  buffer: unknown = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  playbackRate = {
    value: 1,
    setValueAtTime(v: number) {
      this.value = v;
    },
  };
  onended: (() => void) | null = null;
  offset = 0;
  connect<T>(n: T): T {
    return n;
  }
  start(_when: number, offset: number) {
    this.offset = offset;
    active.add(this);
  }
  stop() {
    active.delete(this);
  }
}

const ctx = {
  get currentTime() {
    return now;
  },
  createBufferSource: () => new FakeSource(),
  createGain: () => ({ gain: { value: 1 }, connect: <T>(n: T): T => n, disconnect() {} }),
  destination: {},
};

function makeDeck(duration = 300): DeckPlayer {
  const d = new DeckPlayer('L');
  d.setAudioContext(ctx as unknown as AudioContext);
  d.setDestination({} as AudioNode);
  void d.loadSample({ duration } as AudioBuffer, 'kick' as never);
  return d;
}

function advance(sec: number) {
  now += sec;
  vi.advanceTimersByTime(sec * 1000);
}

describe('DeckPlayer-Transport', () => {
  beforeEach(() => {
    now = 0;
    active.clear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('play() übernimmt die Deck-Rate des Tempo-Faders', () => {
    const d = makeDeck();
    d.setRate(1.08);
    d.play();
    expect([...active][0].playbackRate.value).toBeCloseTo(1.08);
  });

  it('Positionsanzeige entspricht der tatsächlich gespielten Stelle', () => {
    const d = makeDeck();
    d.seek(10);
    d.setRate(1.08);
    d.play();
    advance(2);
    expect(d.getPosition()).toBeCloseTo(10 + 2 * 1.08, 1);
  });

  it('Hot-Cue-Sprung während der Wiedergabe lässt genau eine Quelle laufen', () => {
    const d = makeDeck();
    d.play();
    advance(1);
    d.setHotCue(0, 60);
    d.hotCue(0, 'jump');
    expect(active.size).toBe(1);
    expect([...active][0].offset).toBe(60);
    advance(1);
    expect(d.getPosition()).toBeCloseTo(61, 1);
  });

  it('Ratenwechsel während der Wiedergabe springt nicht in der Anzeige', () => {
    const d = makeDeck();
    d.play();
    advance(10);
    d.setRate(1.5);
    expect(d.getPosition()).toBeCloseTo(10, 1);
    advance(2);
    expect(d.getPosition()).toBeCloseTo(13, 1);
  });

  it('pause() behält die Position, play() setzt dort fort', () => {
    const d = makeDeck();
    d.play();
    advance(5);
    d.pause();
    expect(active.size).toBe(0);
    expect(d.getPosition()).toBeCloseTo(5, 1);
    advance(3);
    d.play();
    expect([...active][0].offset).toBeCloseTo(5, 1);
  });

  it('Auto-Loop läuft nativ (loopStart/loopEnd) ohne Neustarts und ohne Stapeln', () => {
    const d = makeDeck();
    const beat = 60 / 128;
    const grid = Array.from({ length: 200 }, (_, i) => i * beat);
    d.play();
    advance(1.0); // zwischen Beat 2 und 3
    d.autoLoop(1, grid);
    const src = [...active][0];
    expect(src.loop).toBe(true);
    expect(src.loopStart).toBeCloseTo(2 * beat);
    expect(src.loopEnd).toBeCloseTo(3 * beat);
    for (let i = 0; i < 400; i++) advance(0.01);
    expect(active.size).toBe(1);
    expect([...active][0]).toBe(src);
    const pos = d.getPosition();
    expect(pos).toBeGreaterThanOrEqual(2 * beat - 1e-6);
    expect(pos).toBeLessThan(3 * beat);
  });

  it('Loop-Exit schaltet die native Schleife ab', () => {
    const d = makeDeck();
    d.play();
    advance(1);
    d.setLoopIn();
    advance(0.5);
    d.setLoopOut();
    expect([...active][0].loop).toBe(true);
    d.toggleLoop();
    expect([...active][0].loop).toBe(false);
  });

  it('seek() ignoriert NaN statt die Position zu zerstören', () => {
    const d = makeDeck();
    d.seek(42);
    d.seek(Number.NaN);
    expect(d.getPosition()).toBe(42);
  });

  it('ohne AudioContext bleibt play() wirkungslos statt zu werfen', () => {
    const d = new DeckPlayer('R');
    expect(() => d.play()).not.toThrow();
    expect(d.getState().playing).toBe(false);
  });
});
