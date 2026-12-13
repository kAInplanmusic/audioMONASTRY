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
