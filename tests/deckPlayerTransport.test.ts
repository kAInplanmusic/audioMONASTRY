/**
 * DeckPlayer (TODO 2.5 Paket D/E/G): Transport gegen eine Fake-Stimme.
 * Hörbar ist ein Deck nur über die Sample-Stimme seines V2-Kanals
 * (`DeckVoice`); hier wird geprüft, dass der DeckPlayer diese Stimme richtig
 * führt und die Position aus der Audio-Uhr ankert. Abgedeckt sind die Fehler
 * der Simulation vom 2026-12-13: Rate 1.0 bei play()/seek(), Stapeln beim
 * Hot Cue, doppelt gezählter Startpunkt, Timer-Loops.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeckPlayer, type DeckVoice, type DeckVoiceLoop } from '../src/core/mixer/deckPlayer';

let now = 0;

interface Call { op: string; args: unknown[] }

class FakeVoice implements DeckVoice {
  calls: Call[] = [];
  allow = true;
  running = false;
  offset = 0;
  rate = 1;
  loop: DeckVoiceLoop | null = null;
  now() { return now; }
  start(offset: number, rate: number, loop: DeckVoiceLoop | null) {
    this.calls.push({ op: 'start', args: [offset, rate, loop] });
    if (!this.allow) return false;
    this.running = true;
    this.offset = offset;
    this.rate = rate;
    this.loop = loop;
    return true;
  }
  stop() { this.calls.push({ op: 'stop', args: [] }); this.running = false; }
  setRate(rate: number) { this.calls.push({ op: 'rate', args: [rate] }); this.rate = rate; }
  setLoop(loop: DeckVoiceLoop | null) { this.calls.push({ op: 'loop', args: [loop] }); this.loop = loop; }
  keyLock = false;
  setKeyLock(on: boolean) { this.keyLock = on; }
  count(op: string) { return this.calls.filter((c) => c.op === op).length; }
}

function makeDeck(duration = 300): { d: DeckPlayer; v: FakeVoice } {
  const d = new DeckPlayer('L');
  const v = new FakeVoice();
  d.setVoice(v);
  void d.loadSample({ duration } as AudioBuffer, 'kick' as never);
  return { d, v };
}

function advance(sec: number) {
  now += sec;
  vi.advanceTimersByTime(sec * 1000);
}

describe('DeckPlayer-Transport über die V2-Stimme', () => {
  beforeEach(() => {
    now = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('play() startet die Stimme mit der Deck-Rate des Tempo-Faders', () => {
    const { d, v } = makeDeck();
    d.setRate(1.08);
    d.play();
    expect(v.running).toBe(true);
    expect(v.rate).toBeCloseTo(1.08);
    expect(v.offset).toBe(0);
    expect(d.getState().playing).toBe(true);
  });

  it('Positionsanzeige entspricht der tatsächlich gespielten Stelle', () => {
    const { d } = makeDeck();
    d.seek(10);
    d.setRate(1.08);
    d.play();
    advance(2);
    expect(d.getPosition()).toBeCloseTo(10 + 2 * 1.08, 1);
  });

  it('Hot-Cue-Sprung startet die eine Kanalstimme neu an der Zielstelle', () => {
    const { d, v } = makeDeck();
    d.play();
    advance(1);
    d.setHotCue(0, 60);
    d.hotCue(0, 'jump');
    expect(v.count('start')).toBe(2);
    expect(v.offset).toBe(60);
    advance(1);
    expect(d.getPosition()).toBeCloseTo(61, 1);
  });

  it('Hot Cue setzen nimmt die laufende Stelle, nicht den letzten Timerwert', () => {
    const { d } = makeDeck();
    d.play();
    now += 1.234; // ohne Timer-Tick
    d.hotCue(1, 'set');
    expect(d.getState().hotCues[0].position).toBeCloseTo(1.234, 6);
  });

  it('Ratenwechsel während der Wiedergabe geht an die Stimme, ohne Anzeigesprung', () => {
    const { d, v } = makeDeck();
    d.play();
    advance(10);
    d.setRate(1.5);
    expect(v.rate).toBe(1.5);
    expect(v.count('start')).toBe(1);
    expect(d.getPosition()).toBeCloseTo(10, 1);
    advance(2);
    expect(d.getPosition()).toBeCloseTo(13, 1);
  });

  it('Rate wird auf den Bereich der V2-Stimme begrenzt', () => {
    const { d } = makeDeck();
    d.setRate(0.1);
    expect(d.getState().rate).toBe(0.25);
    d.setRate(9);
    expect(d.getState().rate).toBe(4);
  });

  it('Nudge während der Wiedergabe und Rückkehr zur Basis', () => {
    const { d, v } = makeDeck();
    d.setRate(1.04);
    d.play();
    d.nudge(0.04);
    expect(v.rate).toBeCloseTo(1.04 * 1.04);
    d.nudge(0);
    expect(v.rate).toBeCloseTo(1.04);
  });

  it('pause() stoppt die Stimme und behält die Position, play() setzt dort fort', () => {
    const { d, v } = makeDeck();
    d.play();
    advance(5);
    d.pause();
    expect(v.running).toBe(false);
    expect(d.getPosition()).toBeCloseTo(5, 1);
    advance(3);
    d.play();
    expect(v.offset).toBeCloseTo(5, 1);
  });

  it('CUE während der Wiedergabe: einmal stoppen, zurück zum CUE-Punkt, kein Neustart', () => {
    const { d, v } = makeDeck();
    d.seek(20);
    d.cue(); // CUE-Punkt 20 setzen
    d.play();
    advance(4);
    d.cue();
    expect(d.getState().playing).toBe(false);
    expect(d.getPosition()).toBe(20);
    expect(v.count('start')).toBe(1);
    expect(v.running).toBe(false);
  });

  it('Auto-Loop geht als Bereich an die Stimme, ohne Neustart', () => {
    const { d, v } = makeDeck();
    const beat = 60 / 128;
    const grid = Array.from({ length: 200 }, (_, i) => i * beat);
    d.play();
    advance(1.0); // zwischen Beat 2 und 3
    d.autoLoop(1, grid);
    expect(v.loop?.start).toBeCloseTo(2 * beat);
    expect(v.loop?.end).toBeCloseTo(3 * beat);
    for (let i = 0; i < 400; i++) advance(0.01);
    expect(v.count('start')).toBe(1);
    const pos = d.getPosition();
    expect(pos).toBeGreaterThanOrEqual(2 * beat - 1e-6);
    expect(pos).toBeLessThan(3 * beat);
  });

  it('Loop-Exit löst den Bereich an der Stimme', () => {
    const { d, v } = makeDeck();
    d.play();
    advance(1);
    d.setLoopIn();
    advance(0.5);
    d.setLoopOut();
    expect(v.loop).not.toBeNull();
    d.toggleLoop();
    expect(v.loop).toBeNull();
  });

  it('Loop Out vor Loop In wird ignoriert', () => {
    const { d, v } = makeDeck();
    d.seek(10);
    d.setLoopIn();
    d.seek(5);
    d.setLoopOut();
    expect(d.getState().currentLoop?.enabled).toBe(false);
    expect(v.count('loop')).toBe(0);
  });

  it('Trackende ohne Loop beendet das Deck und meldet es', () => {
    const { d, v } = makeDeck(2);
    const ended = vi.fn();
    d.setEndedCallback(ended);
    d.play();
    advance(2.2);
    expect(d.getState().playing).toBe(false);
    expect(d.getPosition()).toBe(2);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(v.running).toBe(false);
    d.play(); // am Ende: wieder von vorn
    expect(v.offset).toBe(0);
  });

  it('abgelehnter Start (kein Main-Halter) lässt das Deck gestoppt', () => {
    const { d, v } = makeDeck();
    v.allow = false;
    d.play();
    expect(d.getState().playing).toBe(false);
  });

  it('Stimmenwechsel stoppt die alte Stimme', () => {
    const { d, v } = makeDeck();
    d.play();
    const next = new FakeVoice();
    d.setVoice(next);
    expect(v.running).toBe(false);
    expect(d.getState().playing).toBe(false);
    expect(d.hasVoice()).toBe(true);
  });

  it('seek() ignoriert NaN statt die Position zu zerstören', () => {
    const { d } = makeDeck();
    d.seek(42);
    d.seek(Number.NaN);
    expect(d.getPosition()).toBe(42);
  });

  it('ohne Stimme bleibt play() wirkungslos statt zu werfen', () => {
    const d = new DeckPlayer('R');
    expect(() => d.play()).not.toThrow();
    expect(d.getState().playing).toBe(false);
  });

  it('Tonart folgt der Rate (Camelot-Suche fand vorher nie einen Treffer)', () => {
    const { d } = makeDeck();
    d.setTrackMetadata(128, '8A', 'Am');
    d.setRate(Math.pow(2, 1 / 12)); // +1 Halbton
    expect(d.getEffectiveKey()).toBe('3A');
    expect(d.getEffectiveNote()).toBe('A#m');
  });

  it('nach mehreren Umläufen: halbieren, verdoppeln und Exit behalten die hörbare Stelle', () => {
    const { d } = makeDeck();
    d.play(); advance(10);
    d.restoreLoop({ start: 8, end: 12, enabled: true });
    advance(15); // 10 → 25, im Loop 8–12: 9
    expect(d.getPosition()).toBeCloseTo(9, 6);
    d.restoreLoop({ start: 8, end: 10, enabled: true });
    expect(d.getPosition()).toBeCloseTo(9, 6);
    advance(4);
    d.restoreLoop({ start: 8, end: 12, enabled: true });
    expect(d.getPosition()).toBeCloseTo(9, 6);
    advance(8);
    d.restoreLoop({ start: 8, end: 12, enabled: false });
    expect(d.getPosition()).toBeCloseTo(9, 6);
    d.beatJump(16, 120);
    expect(d.getPosition()).toBeCloseTo(17, 6);
  });

  it.each([
    ['läuft', 300, true], ['läuft, Loop bis zum Titelende', 40, true],
    ['Pause', 300, false], ['Pause, Loop bis zum Titelende', 40, false],
  ] as const)('Beat Jump über das Loop-Ende zählt im Loop weiter (%s)', (_n, duration, playing) => {
    const { d, v } = makeDeck(duration);
    d.seek(39.9);
    d.restoreLoop({ start: 30, end: 40, enabled: true });
    if (playing) d.play();
    d.beatJump(1, 120); // 40,4 s → 30,4 s
    expect(d.getPosition()).toBeCloseTo(30.4, 6);
    if (!playing) d.play(); // vorher bei Pause am Titelende: Start bei 0 s
    expect(v.offset).toBeCloseTo(30.4, 6);
    advance(0.5);
    expect(d.getPosition()).toBeCloseTo(30.9, 6);
  });
});

it('wartet mit der Position, bis der Einsatz im Audio-Takt kommt', () => {
  const player = new DeckPlayer('R'), starts: unknown[][] = [];
  now = 10;
  player.setVoice({ now: () => now, start: (...a) => { starts.push(a); return true; }, stop() {}, setRate() {}, setLoop() {}, setKeyLock() {} });
  void player.loadSample({ duration: 100 } as AudioBuffer, 'channel10');
  player.play({ channel: 'channel9', deck: 0, position: 32, wait: 0.5 });
  expect(starts[0][3]).toEqual({ channel: 'channel9', deck: 0, position: 32, wait: 0.5 });
  now = 10.4; expect(player.getPosition()).toBe(0);
  now = 11.5; expect(player.getPosition()).toBeCloseTo(1, 9);
  player.stopToCue();
});
