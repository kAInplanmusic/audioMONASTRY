// @vitest-environment node
/**
 * TODO 2.6 I4 · Transportposition mit Tempo-Map: Capture-Fenster, Deck-/Anzeige-
 * Phase, „nächste volle Bar“ und dropMONK-Uhr rechnen ab Takt 1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventCaptureLog } from '../src/core/capture/eventCaptureLog';
import { buildCaptureResult } from '../src/core/capture/captureSession';
import { barStartSeconds, barStartSixteenth, nextBarsBoundary, tempoSegments } from '../src/core/audio/live/meter';
import { ClockBridge } from '../src/core/drop/ClockBridge';

const MAP = [{ bar: 3, bpm: 60, timeSig: '3/4' as const }];
const SEGS = tempoSegments(MAP, 120, '4/4');

describe('Capture-Fenster', () => {
  it('langsameres Segment: die letzten 16 Takte sind vollständig dabei', () => {
    const log = new EventCaptureLog();
    const t0 = 5;
    // Takt 4 liegt mit 60 BPM weiter zurück als 16 Takte bei 120 BPM/4-4 (32 s).
    log.record(t0 + barStartSeconds(4, SEGS), 'trigger', 'channel1', -1, 1);
    log.record(t0 + barStartSeconds(19, SEGS), 'trigger', 'channel2', -1, 1);
    const r = buildCaptureResult({
      log, handle: null, supported: true, nowSec: t0 + barStartSeconds(19, SEGS) + 1, bpm: 120,
      transportStartSec: t0, timeSignature: '4/4', tempoMap: MAP,
    });
    expect(r.bars).toHaveLength(16);
    expect(r.bars[0].channel1[0]).toBe(true);
    expect(r.bars[15].channel2[0]).toBe(true);
  });
});

describe('nextBarsBoundary', () => {
  it('zählt ab Takt 1 über Taktartwechsel, auf der Grenze gilt die folgende', () => {
    expect(nextBarsBoundary(0, 1, SEGS)).toBe(16);
    expect(nextBarsBoundary(16, 1, SEGS)).toBe(32);
    expect(nextBarsBoundary(33, 1, SEGS)).toBe(44);
    expect(nextBarsBoundary(10, 4, SEGS)).toBe(barStartSixteenth(5, SEGS));
  });
});

describe('ClockBridge auf der Transportposition', () => {
  const plain = tempoSegments([], 120, '4/4');

  it('mitten im Takt geöffnet: der Drop kommt auf der echten Eins', () => {
    const clock = new ClockBridge();
    clock.initialize(120, 48000);
    clock.updatePosition(23, plain); // Takt 2, Step 8
    const spy = vi.fn();
    clock.scheduleDrop(spy, '1bar');
    clock.updatePosition(31.9, plain);
    expect(spy).not.toHaveBeenCalled();
    clock.updatePosition(32, plain);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('Tempowechsel während des Wartens verschiebt die Taktgrenze nicht', () => {
    const clock = new ClockBridge();
    clock.initialize(120, 48000);
    clock.updatePosition(2, plain);
    const spy = vi.fn();
    clock.scheduleDrop(spy, '1bar');
    const faster = tempoSegments([], 180, '4/4');
    clock.updatePosition(15, faster);
    expect(spy).not.toHaveBeenCalled();
    clock.updatePosition(16, faster);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('Tempo-Map: Tempo, Taktart und Abstand gelten an der Position', () => {
    const clock = new ClockBridge();
    clock.initialize(120, 48000);
    clock.updatePosition(38, SEGS); // Takt 3 (3/4, 60 BPM), halb durch
    expect(clock.getClockState().bpm).toBe(60);
    expect(clock.getTimeSignature()).toBe('3/4');
    expect(clock.getClockState().currentBar).toBe(2);
    expect(clock.getDelayToQuantizationMs('1bar')).toBeCloseTo(1500, 0);
    clock.updatePosition(28, SEGS); // 4 Sechzehntel bis zum Wechsel, dann 60 BPM
    expect(clock.getDelayToQuantizationMs('2bar')).toBeCloseTo(500, 0);
  });

  it('Neustart: ein wartender Drop zählt vom neuen Lauf', () => {
    const clock = new ClockBridge();
    clock.initialize(120, 48000);
    clock.updatePosition(100, plain);
    const spy = vi.fn();
    clock.scheduleDrop(spy, '1bar');
    clock.setStopped();
    clock.updatePosition(0, plain);
    clock.updatePosition(16, plain);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('audioEngine-Transportposition', () => {
  interface Internals {
    isPlaying: boolean; ctx: unknown; followedClock: unknown;
    onV2Step(info: Record<string, unknown>): void;
    monitor: { isMainHolderActive(): boolean };
  }
  const clock = { currentTime: 0, sampleRate: 48000 };
  let engine: typeof import('../src/utils/audioEngine')['audioEngine'];
  let mod: typeof import('../src/utils/audioEngine');
  let inner: Internals;
  let prev: { playing: boolean; ctx: unknown };

  beforeEach(async () => {
    mod = await import('../src/utils/audioEngine');
    engine = mod.audioEngine;
    inner = engine as unknown as Internals;
    prev = { playing: inner.isPlaying, ctx: inner.ctx };
    inner.ctx = clock;
    inner.isPlaying = true;
    engine.setBpm(120);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.spyOn(inner.monitor, 'isMainHolderActive').mockReturnValue(true);
    vi.spyOn(engine.v2LiveSink, 'stopTransport').mockReturnValue(true);
    engine.stop();
    inner.isPlaying = prev.playing;
    inner.ctx = prev.ctx;
    mod.setProjectClockMeterReader(null);
    vi.restoreAllMocks();
  });
  const step = (absStep: number, timeSec: number, secondsPerStep = 0.125): void =>
    inner.onV2Step({ step: absStep % 16, timeSec, secondsPerStep, absStep });

  it('Sekunden ab Takt 1, nicht ab Audiostart; gestoppt 0', () => {
    clock.currentTime = 107;
    engine.v2LiveSink.onTransportStarted?.(105 * 48000, 105);
    step(16, 107);
    clock.currentTime = 107.25;
    expect(engine.getTransportSeconds()).toBeCloseTo(2.25, 9);
    expect(engine.getTransportPosition()?.sixteenth).toBeCloseTo(18, 9);
    inner.isPlaying = false;
    expect(engine.getTransportSeconds()).toBe(0);
  });

  it('nach einem Tempowechsel im Lauf stimmt die Position weiter', () => {
    engine.v2LiveSink.onTransportStarted?.(0, 0);
    step(32, 4);
    vi.spyOn(engine.v2LiveSink, 'updateTransport').mockReturnValue(true);
    engine.setBpm(60);
    step(34, 4.5, 0.25);
    clock.currentTime = 5;
    expect(engine.getTransportPosition()?.sixteenth).toBeCloseTo(36, 9);
  });

  it('scheduleAtNextBar trifft die nächste Taktgrenze', () => {
    vi.useFakeTimers();
    engine.v2LiveSink.onTransportStarted?.(0, 0);
    step(12, 1.5);
    clock.currentTime = 1.5;
    const spy = vi.fn();
    engine.scheduleAtNextBar(spy);
    for (let ms = 0; ms < 490; ms += 10) { vi.advanceTimersByTime(10); clock.currentTime += 0.01; }
    expect(spy).not.toHaveBeenCalled();
    clock.currentTime = 2.001;
    vi.advanceTimersByTime(100);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('STOP verwirft den wartenden Einsatz; ohne Transport sofort', () => {
    vi.useFakeTimers();
    engine.v2LiveSink.onTransportStarted?.(0, 0);
    step(12, 1.5);
    clock.currentTime = 1.5;
    const spy = vi.fn();
    engine.scheduleAtNextBar(spy);
    vi.spyOn(inner.monitor, 'isMainHolderActive').mockReturnValue(true);
    vi.spyOn(engine.v2LiveSink, 'stopTransport').mockReturnValue(true);
    engine.stop();
    vi.advanceTimersByTime(5000);
    expect(spy).not.toHaveBeenCalled();
    engine.scheduleAtNextBar(spy);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
