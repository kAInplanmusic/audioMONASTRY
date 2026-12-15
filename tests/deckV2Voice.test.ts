/**
 * V2-Sample-Stimme als DJ-Deck-Stimme: Loop-Bereich, Ratenwechsel ohne
 * Positionssprung und Port-Befehle des V2LiveSink.
 */
import { describe, expect, it } from 'vitest';
import { V2SinkEngine } from '../src/core/audio/live/V2SinkEngine';
import { V2LiveSink } from '../src/core/audio/backends/V2LiveSink';
import type { IProcessingContext } from '../src/core/audio/types';

const CTX: IProcessingContext = { sampleRate: 48000, bufferSize: 128, quantum: 128 / 48000, currentTime: 0 };

interface PlaybackProbe { position: number; playing: boolean; loop: boolean; rate: number; loopStart: number; loopEnd: number }
const probe = (e: V2SinkEngine, ch: string): PlaybackProbe =>
  (e as unknown as { samplePlayback: Map<string, PlaybackProbe> }).samplePlayback.get(ch)!;

function engineWith(seconds = 2): V2SinkEngine {
  const e = new V2SinkEngine(48000, 128);
  const src = new Float32Array(48000 * seconds);
  for (let i = 0; i < src.length; i++) src[i] = Math.sin(i / 10) * 0.5;
  e.setSampleBuffer('channel1', src, null, 48000);
  return e;
}

const render = (e: V2SinkEngine, blocks: number) => {
  for (let b = 0; b < blocks; b++) e.render(CTX);
};

describe('V2-Sample-Stimme für DJ-Decks', () => {
  it('startet ab Offset mit Rate und bleibt im Loop-Bereich', () => {
    const e = engineWith();
    e.triggerSample('channel1', { offset: 0.5, rate: 1, loop: true, loopStart: 0.5, loopEnd: 0.6 });
    render(e, 200); // ~0,53 s
    const st = probe(e, 'channel1');
    expect(st.playing).toBe(true);
    expect(st.position).toBeGreaterThanOrEqual(24000);
    expect(st.position).toBeLessThan(28800);
  });

  it('setSampleRate ändert die Rate ohne Positionssprung', () => {
    const e = engineWith();
    e.triggerSample('channel1', { offset: 0, rate: 1 });
    render(e, 10);
    const before = probe(e, 'channel1').position;
    e.setSampleRate('channel1', 1.5);
    render(e, 1);
    expect(probe(e, 'channel1').position).toBeCloseTo(before + 128 * 1.5, 6);
  });

  it('setSampleLoop(null) lässt die Wiedergabe über das Bereichsende weiterlaufen', () => {
    const e = engineWith();
    e.triggerSample('channel1', { offset: 0, rate: 1, loop: true, loopStart: 0, loopEnd: 0.01 });
    render(e, 20);
    expect(probe(e, 'channel1').position).toBeLessThan(480);
    e.setSampleLoop('channel1', null);
    render(e, 20);
    const st = probe(e, 'channel1');
    expect(st.loop).toBe(false);
    expect(st.position).toBeGreaterThan(480);
  });

  it('setSampleLoop während der Wiedergabe springt in den Bereich zurück', () => {
    const e = engineWith();
    e.triggerSample('channel1', { offset: 0, rate: 1 });
    render(e, 100); // 12800
    e.setSampleLoop('channel1', { start: 0.1, end: 0.2 }); // 4800..9600
    render(e, 1);
    const pos = probe(e, 'channel1').position;
    expect(pos).toBeGreaterThanOrEqual(4800);
    expect(pos).toBeLessThan(9600);
  });

  it('V2LiveSink: Deck-Befehle ohne Verbindung liefern false', () => {
    const sink = new V2LiveSink();
    expect(sink.startDeckSample('channel1', { offset: 0, rate: 1, loop: null })).toBe(false);
    expect(sink.setSampleRate('channel1', 1)).toBe(false);
    expect(sink.setSampleLoop('channel1', null)).toBe(false);
  });
});

interface DeckProbe { channelIdx: number; state: PlaybackProbe }
const deckProbe = (e: V2SinkEngine, d: number): DeckProbe =>
  (e as unknown as { deckVoices: DeckProbe[] }).deckVoices[d];
const ch1Out = (e: V2SinkEngine): Float32Array =>
  (e as unknown as { sampleOutL: Float32Array[] }).sampleOutL[0];

describe('D1: eigene Stimme je Deck', () => {
  it('Trigger auf dem Deck-Kanal stoppt das Deck nicht', () => {
    const e = engineWith();
    expect(e.triggerDeck(0, 'channel1', { offset: 0.5, rate: 1 })).toBe(true);
    render(e, 10);
    const before = deckProbe(e, 0).state.position;
    e.triggerSample('channel1', { offset: 0 }); // Sequenzer/Pad
    e.render(CTX, [{ track: 'channel1', startSample: 0, velocity: 1 } as never]);
    render(e, 9);
    const st = deckProbe(e, 0).state;
    expect(e.isDeckPlaying(0)).toBe(true);
    expect(st.position).toBeCloseTo(before + 10 * 128, 6);
    expect(probe(e, 'channel1').playing).toBe(true);
    expect(probe(e, 'channel1').position).toBeLessThan(2000);
  });

  it('zwei Decks auf einem Kanal laufen unabhängig', () => {
    const e = engineWith();
    e.triggerDeck(0, 'channel1', { offset: 0, rate: 1 });
    e.triggerDeck(1, 'channel1', { offset: 1, rate: 1.5 });
    render(e, 20);
    e.stopDeck(0);
    render(e, 20);
    expect(e.isDeckPlaying(0)).toBe(false);
    expect(e.isDeckPlaying(1)).toBe(true);
    expect(deckProbe(e, 0).state.position).toBeCloseTo(20 * 128, 6);
    expect(deckProbe(e, 1).state.position).toBeCloseTo(48000 + 40 * 128 * 1.5, 6);
    e.setDeckRate(1, 1);
    e.setDeckLoop(1, { start: 1, end: 1.01 });
    render(e, 10);
    const p = deckProbe(e, 1).state.position;
    expect(p).toBeGreaterThanOrEqual(48000);
    expect(p).toBeLessThan(48480);
    expect(e.isSamplePlaying('channel1')).toBe(false);
  });

  it('Deck-Stimme klingt im Kanalzug, zusammen mit der Kanal-Stimme', () => {
    const e = engineWith();
    e.triggerDeck(0, 'channel1', { offset: 0.5, rate: 1 });
    render(e, 1);
    const deckOnly = Float32Array.from(ch1Out(e).subarray(0, 128));
    expect(deckOnly.some((v) => v !== 0)).toBe(true);
  });

  it('Loop-Rand: Hermite liest Nachbarn im Loop-Bereich (kein Klick)', () => {
    const e = new V2SinkEngine(48000, 128);
    // Loop [1000, 1100) enthält genau eine Sinusperiode (nahtlos gewickelt);
    // außerhalb steht 1.0 – liest die Interpolation am Rand Nachbarn außerhalb
    // des Bereichs, entsteht ein Sprung.
    const src = new Float32Array(48000).fill(1);
    for (let i = 1000; i < 1100; i++) src[i] = Math.sin((2 * Math.PI * i) / 100) * 0.5;
    e.setSampleBuffer('channel1', src, null, 44100); // advance != 1 → Interpolation
    e.triggerDeck(0, 'channel1', { offset: 1000 / 44100, rate: 1, loop: true, loopStart: 1000 / 44100, loopEnd: 1100 / 44100 });
    let maxStep = 0;
    let prev = Number.NaN;
    for (let b = 0; b < 40; b++) {
      e.render(CTX);
      const out = (e as unknown as { deckVoices: { outL: Float32Array }[] }).deckVoices[0].outL;
      for (let i = 0; i < 128; i++) {
        if (Number.isFinite(prev)) maxStep = Math.max(maxStep, Math.abs(out[i] - prev));
        prev = out[i];
      }
    }
    // Sinus mit Periode 100 Quell-Samples, 44,1→48 kHz: max. Steigung ≈ 0,5·2π/100·0,919 ≈ 0,029.
    expect(maxStep).toBeLessThan(0.035);
  });
});
