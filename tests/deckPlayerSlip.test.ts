/**
 * G3 Slip-Mode: Während Hot-Cue-Halten, Loop und Scratch läuft ein
 * Schattenkopf mit der Deck-Rate weiter; danach geht es dort weiter.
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

describe('DeckPlayer Slip-Mode (G3)', () => {
  beforeEach(() => { now = 0; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('Hot Cue halten mit Slip: Loslassen spielt an der Schattenposition weiter', () => {
    const { d, v } = makeDeck();
    d.setSlipMode(true);
    d.seek(10);
    d.play();
    advance(2); // 12 s
    d.hotCueHold(50);
    expect(v.offset).toBe(50);
    advance(3);
    expect(d.getSlipPosition()).toBeCloseTo(15, 6);
    d.hotCueRelease();
    expect(v.offset).toBeCloseTo(15, 6);
    expect(d.getPosition()).toBeCloseTo(15, 6);
    expect(d.getSlipPosition()).toBeNull();
  });

  it('Loop verlassen mit Slip: weiter an der Schattenposition', () => {
    const { d, v } = makeDeck();
    d.setSlipMode(true);
    d.seek(20);
    d.play();
    d.restoreLoop({ start: 20, end: 21, enabled: true });
    advance(4.5);
    expect(d.getPosition()).toBeCloseTo(20.5, 6); // im Loop
    d.restoreLoop({ start: 20, end: 21, enabled: false });
    expect(v.offset).toBeCloseTo(24.5, 6);
    expect(v.loop).toBeNull();
    advance(1);
    expect(d.getPosition()).toBeCloseTo(25.5, 6);
  });

  it('Slip aus: Verhalten unverändert (Loop-Exit bleibt im Umlauf, kein Schatten)', () => {
    const { d, v } = makeDeck();
    d.seek(20);
    d.play();
    d.restoreLoop({ start: 20, end: 21, enabled: true });
    advance(4.5);
    d.toggleLoop();
    expect(d.getSlipPosition()).toBeNull();
    expect(d.getPosition()).toBeCloseTo(20.5, 6);
    d.hotCueHold(50);
    d.hotCueRelease();
    expect(v.offset).toBe(50);
    expect(d.getPosition()).toBeCloseTo(50, 6);
  });

  it('Rate ≠ 1: Schatten läuft mit der Deck-Rate (auch nach Ratenwechsel, Key Lock)', () => {
    const { d, v } = makeDeck();
    d.setKeyLock(true);
    d.setSlipMode(true);
    d.setRate(1.5);
    d.seek(10);
    d.play();
    d.scratchStart();
    d.seek(5);
    advance(2); // Schatten 10 + 3
    d.setRate(0.5);
    advance(2); // + 1
    expect(d.getSlipPosition()).toBeCloseTo(14, 6);
    d.scratchEnd();
    expect(v.offset).toBeCloseTo(14, 6);
  });

  it('Pause friert den Schatten ein', () => {
    const { d } = makeDeck();
    d.setSlipMode(true);
    d.play();
    d.hotCueHold(40);
    advance(1);
    d.pause();
    advance(5);
    expect(d.getSlipPosition()).toBeCloseTo(1, 6);
  });
});
