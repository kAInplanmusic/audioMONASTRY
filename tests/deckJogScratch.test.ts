/**
 * E4/G3 Jog-Scratch: Rate folgt der Tellerbewegung über die vorhandene
 * Rate-Nachricht der Stimme, Loslassen stellt die Rate zurück und springt mit
 * Slip an den Schattenkopf. Plus reine Jog-Logik (core/mixer/jogScratch.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { angleDelta, isJogTop, jogScratchRate, midiJog, JOG_REV_PER_SEC } from '../src/core/mixer/jogScratch';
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

describe('DeckPlayer Jog-Scratch', () => {
  beforeEach(() => { now = 0; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('Rate folgt dem Scratch, Ende stellt die Rate zurück (ohne Slip: kein Sprung)', () => {
    const { d, v } = makeDeck();
    d.setRate(1.04);
    d.seek(10);
    d.play();
    d.scratchStart();
    expect(d.isScratching()).toBe(true);
    d.scratchRate(2);
    expect(v.rate).toBe(2);
    d.scratchRate(0); // rückwärts/Stillstand: auf Stimmbereich geklemmt
    expect(v.rate).toBe(0.25);
    const starts = v.count('start');
    d.scratchEnd();
    expect(d.isScratching()).toBe(false);
    expect(v.rate).toBeCloseTo(1.04, 6);
    expect(v.count('start')).toBe(starts);
  });

  it('Mit Slip: nach dem Scratch an der Schattenposition weiter', () => {
    const { d, v } = makeDeck();
    d.setSlipMode(true);
    d.seek(10);
    d.play();
    d.scratchStart();
    d.scratchRate(0.25);
    advance(4); // Schatten: 14 s, Kopf: 11 s
    d.scratchEnd();
    expect(d.getPosition()).toBeCloseTo(14, 3);
    expect(v.rate).toBe(1);
  });

  it('Tempo-Fader während Scratch ändert nur die Rückkehr-Rate', () => {
    const { d, v } = makeDeck();
    d.play();
    d.scratchStart();
    d.scratchRate(3);
    d.setRate(1.08);
    expect(v.rate).toBe(3);
    d.scratchEnd();
    expect(v.rate).toBeCloseTo(1.08, 6);
  });

  it('scratchRate ohne scratchStart wirkt nicht', () => {
    const { d, v } = makeDeck();
    d.play();
    d.scratchRate(3);
    expect(v.rate).toBe(1);
  });
});

describe('Jog-Logik', () => {
  it('eine Umdrehung in Nenngeschwindigkeit = Rate 1', () => {
    expect(jogScratchRate(2 * Math.PI, 1 / JOG_REV_PER_SEC)).toBeCloseTo(1, 6);
    expect(jogScratchRate(1, 0)).toBeNull();
  });
  it('Winkeldifferenz über die ±π-Grenze', () => {
    expect(angleDelta(Math.PI - 0.1, -Math.PI + 0.1)).toBeCloseTo(0.2, 6);
  });
  it('Teller oben vs. Außenring', () => {
    expect(isJogTop(50, 50, 50, 50, 50)).toBe(true);
    expect(isJogTop(98, 50, 50, 50, 50)).toBe(false);
  });
  it('MIDI-Jog: Berührung = Scratch-Rate, sonst Nudge', () => {
    expect(midiJog(0.75, true)).toEqual({ scratchRate: 1.5 });
    expect(midiJog(0.5, false)).toEqual({ nudge: 0 });
  });
});
