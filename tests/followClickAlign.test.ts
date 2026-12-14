// @vitest-environment node
/**
 * TODO I1: Folger-Klick um die Main-Ausspielverzögerung des Geräts verschoben.
 * Echter v2SinkProcessor; Halter unverändert; Messung vor Konfiguration;
 * Glättung begrenzt.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildFollowMessage, type SharedClockState } from '../src/core/audio/live/sharedTransportClock';
import {
  CONFIGURED_MAIN_LEAD_MS, MAX_STEP_PER_SAMPLE_MS, MEASUREMENT_STALE_MS,
  MainClickAlign, MainPlayoutDelayEstimator, formatClickAlignment, mainClickAlign,
  resolveMainListenPath, webRtcPlayoutDelayMs,
} from '../src/core/audio/live/followClickAlign';
import { v2MasteringLookaheadSamples } from '../src/core/audio/live/v2Pdc';

const SR = 48000;
const Q = 128;
interface Port { onmessage: ((e: { data?: Record<string, unknown> }) => void) | null; postMessage: (m: Record<string, unknown>) => void }
interface Proc { port: Port; process(i: Float32Array[][], o: Float32Array[][]): boolean }
let Ctor: (new () => Proc) | null = null;

beforeAll(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.sampleRate = SR; g.currentFrame = 0; g.currentTime = 0;
  g.AudioWorkletProcessor = class { port = { onmessage: null, postMessage: () => {} }; };
  g.registerProcessor = (_n: string, c: new () => Proc) => { Ctor = c; };
  await import('../src/audio/worklets/v2SinkProcessor.ts');
});

const state = (o: Partial<SharedClockState> = {}): SharedClockState => ({
  playing: true, bpm: 120, anchorServerMs: 10_000, anchorStep: 0, stepCount: 16, epoch: 1, ...o,
});

function firstOnset(msg: Record<string, unknown>): number {
  const p = new Ctor!();
  const send = (data: Record<string, unknown>) => p.port.onmessage?.({ data });
  send({ type: 'metronome', metronomeEnabled: true, metronomeVolume: 1, timeSignature: '4/4' });
  send(msg);
  const g = globalThis as unknown as Record<string, number>;
  for (let b = 0; b < Math.ceil((1.5 * SR) / Q); b++) {
    const f = b * Q; g.currentFrame = f; g.currentTime = f / SR;
    const out = [new Float32Array(Q), new Float32Array(Q)];
    p.process([], [out]);
    for (let i = 0; i < Q; i++) if (Math.abs(out[0][i]) > 1e-4) return f + i;
  }
  return -1;
}

describe('Folger-Klick · Main-Angleich', () => {
  it('Klick-Frame um die angegebene Verzögerung verschoben', () => {
    // Serverzeit 10 375 ms → ohne Verzögerung Position 3, mit 250 ms Position 1 (Schlag Pos. 4).
    const base = buildFollowMessage(state(), 1375, 9000, 0);
    const shifted = buildFollowMessage(state(), 1375, 9000, 0, 250);
    expect(shifted.followPosition).toBe(base.followPosition - 2);
    const pdc = v2MasteringLookaheadSamples(SR);
    const a = firstOnset(base);
    const b = firstOnset(shifted);
    expect(a).toBe(6000 + pdc);
    expect(b - a).toBe(Math.round(0.25 * SR));
  });

  it('Messung hat Vorrang vor dem konfigurierten Wert; veraltet → konfiguriert', () => {
    const e = new MainPlayoutDelayEstimator();
    expect(e.current(0)).toEqual({ delayMs: CONFIGURED_MAIN_LEAD_MS, source: 'konfiguriert' });
    e.report(1340, 0);
    expect(e.current(10)).toEqual({ delayMs: 1340, source: 'gemessen' });
    expect(e.current(MEASUREMENT_STALE_MS + 1).source).toBe('konfiguriert');
    e.report(-5, 0); e.report(Number.NaN, 0);
    expect(formatClickAlignment(e.current(0))).toBe('Klick +1340 ms an Main angeglichen (gemessen)');
  });

  it('Glättung ist je Messung begrenzt', () => {
    const e = new MainPlayoutDelayEstimator();
    e.report(1000, 0);
    e.report(3000, 100);
    expect(e.current(100).delayMs).toBe(1000 + MAX_STEP_PER_SAMPLE_MS);
    e.report(1010, 200);
    const v = e.current(200).delayMs;
    expect(v).toBeGreaterThan(1000);
    expect(v).toBeLessThan(1000 + MAX_STEP_PER_SAMPLE_MS);
  });
});

describe('Klick-Angleich · nur gehörter Pfad', () => {
  it('Pfadwahl: Backend > WebRTC > keiner; ohne Main-Anteil keiner', () => {
    expect(resolveMainListenPath({ backendPlaying: true, privateMonitorReceiving: true, mainAudible: true })).toBe('backend');
    expect(resolveMainListenPath({ backendPlaying: false, privateMonitorReceiving: true, mainAudible: true })).toBe('webrtc');
    expect(resolveMainListenPath({ backendPlaying: false, privateMonitorReceiving: false, mainAudible: true })).toBe('none');
    expect(resolveMainListenPath({ backendPlaying: true, privateMonitorReceiving: true, mainAudible: false })).toBe('none');
  });

  it('1 s konfiguriert nur auf dem Backend-Pfad; WebRTC/keiner ohne Messung → 0, nicht angeglichen', () => {
    const a = new MainClickAlign();
    expect(a.current(0)).toEqual({ delayMs: 0, source: 'nicht angeglichen' });
    a.setPath('webrtc');
    expect(a.current(0)).toEqual({ delayMs: 0, source: 'nicht angeglichen' });
    expect(formatClickAlignment(a.current(0))).toBe('Klick nicht an Main angeglichen (keine Messung)');
    a.backend.report(1200, 0);
    expect(a.current(0).delayMs).toBe(0);
    a.webrtc.report(85, 0);
    expect(a.current(0)).toEqual({ delayMs: 85, source: 'gemessen' });
    a.setPath('backend');
    expect(a.current(0)).toEqual({ delayMs: 1200, source: 'gemessen' });
    a.backend.reset();
    expect(a.current(0)).toEqual({ delayMs: CONFIGURED_MAIN_LEAD_MS, source: 'konfiguriert' });
  });

  it('WebRTC-Verzögerung aus Jitterpuffer-Delta + RTT/2', () => {
    const p = { jitterBufferDelay: 10, jitterBufferEmittedCount: 100_000, roundTripTimeS: 0.04 };
    expect(webRtcPlayoutDelayMs(null, p)).toBeNull();
    const n = { jitterBufferDelay: 10 + 48_000 * 0.06, jitterBufferEmittedCount: 148_000, roundTripTimeS: 0.04 };
    expect(webRtcPlayoutDelayMs(p, n)).toBeCloseTo(80, 6);
    expect(webRtcPlayoutDelayMs(p, p)).toBeNull();
  });
});

describe('audioEngine · Klick-Angleich', () => {
  afterEach(() => { vi.restoreAllMocks(); mainClickAlign.reset(); });

  it('Folger auf Backend-Pfad: konfiguriert ohne Messung, sonst gemessen', async () => {
    const { audioEngine } = await import('../src/utils/audioEngine');
    const internals = audioEngine as unknown as { monitor: { isMainHolderActive(): boolean } };
    vi.spyOn(internals.monitor, 'isMainHolderActive').mockReturnValue(false);
    const follow = vi.spyOn(audioEngine.v2LiveSink, 'followTransport').mockReturnValue(true);
    vi.spyOn(audioEngine.v2LiveSink, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(audioEngine.v2LiveSink, 'currentContextFrame').mockReturnValue(0);
    audioEngine.setSharedClockBridge({ publish: vi.fn(), serverOffsetMs: () => 0 });
    const anchor = performance.now() + 5000;
    mainClickAlign.setPath('backend');
    audioEngine.followSharedClock(state({ anchorServerMs: anchor }));
    expect(audioEngine.followClickAlignment?.source).toBe('konfiguriert');
    const configured = follow.mock.calls[0][0].followPosition;
    mainClickAlign.backend.report(1500, performance.now());
    audioEngine.followSharedClock(state({ anchorServerMs: anchor }));
    expect(audioEngine.followClickAlignment).toEqual({ delayMs: 1500, source: 'gemessen' });
    // 500 ms mehr Verzögerung = 4 Steps weniger (± Laufzeit zwischen den Aufrufen).
    expect(configured - follow.mock.calls[1][0].followPosition).toBeCloseTo(4, 0);
    audioEngine.setSharedClockBridge(null);
  });

  it('Halter: kein Angleich, kein Folgen', async () => {
    const { audioEngine } = await import('../src/utils/audioEngine');
    const internals = audioEngine as unknown as { monitor: { isMainHolderActive(): boolean } };
    vi.spyOn(internals.monitor, 'isMainHolderActive').mockReturnValue(true);
    const follow = vi.spyOn(audioEngine.v2LiveSink, 'followTransport');
    mainClickAlign.setPath('backend');
    mainClickAlign.backend.report(1500, performance.now());
    audioEngine.followSharedClock(state());
    expect(follow).not.toHaveBeenCalled();
    expect(audioEngine.followClickAlignment).toBeNull();
  });
});
