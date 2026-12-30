// @vitest-environment node
/**
 * TODO 2.6 I1/I2: gemeinsame Transport-Phase für Nicht-Halter.
 * Echter v2SinkProcessor im Folgemodus (nur Metronom/Count-in), reine
 * Extrapolation aus Serverzeit + Offset, und Nicht-Halter starten keinen Transport.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildFollowMessage,
  localToServerMs,
  msPerStep,
  parseSharedClock,
  reanchorSharedClock,
  sharedClockPosition,
  type SharedClockState,
} from '../src/core/audio/live/sharedTransportClock';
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

function make() {
  const msgs: Record<string, unknown>[] = [];
  const p = new Ctor!();
  p.port.postMessage = (m) => { msgs.push({ ...m }); };
  const send = (data: Record<string, unknown>) => p.port.onmessage?.({ data });
  const onsets: number[] = [];
  let silent = 1000;
  const run = (from: number, blocks: number) => {
    const g = globalThis as unknown as Record<string, number>;
    for (let b = 0; b < blocks; b++) {
      const f = from + b * Q;
      g.currentFrame = f; g.currentTime = f / SR;
      const out = [new Float32Array(Q), new Float32Array(Q)];
      p.process([], [out]);
      for (let i = 0; i < Q; i++) {
        if (Math.abs(out[0][i]) > 1e-4) { if (silent > 200) onsets.push(f + i); silent = 0; } else silent++;
      }
    }
  };
  return { msgs, send, run, onsets };
}

const state = (o: Partial<SharedClockState> = {}): SharedClockState => ({
  playing: true, bpm: 120, anchorServerMs: 10_000, anchorStep: 0, stepCount: 16, epoch: 1, ...o,
});

describe('sharedTransportClock · Extrapolation', () => {
  it('Position folgt BPM und Serverzeit', () => {
    expect(msPerStep(120)).toBe(125);
    expect(sharedClockPosition(state(), 10_000)).toBe(0);
    expect(sharedClockPosition(state(), 10_500)).toBe(4);
    expect(sharedClockPosition(state({ bpm: 60 }), 10_500)).toBe(2);
    expect(sharedClockPosition(state({ playing: false, anchorStep: 7 }), 99_999)).toBe(7);
  });

  it('Clock-Offset wird auf lokale Zeit addiert', () => {
    expect(localToServerMs(1000, 9_250)).toBe(10_250);
    const msg = buildFollowMessage(state(), 1000, 9_250, 4800);
    expect(msg.followPosition).toBe(2);
    expect(msg.followFrame).toBe(4800);
    expect(msg.type).toBe('follow-transport');
  });

  it('BPM-Wechsel verankert ohne Phasensprung neu; Neustart beginnt bei 0', () => {
    const a = state();
    const b = reanchorSharedClock(a, { playing: true, bpm: 140, stepCount: 16, serverNowMs: 11_000, epoch: 1 });
    expect(b.anchorStep).toBe(8);
    expect(sharedClockPosition(b, 11_000)).toBe(8);
    const c = reanchorSharedClock(b, { playing: true, bpm: 140, stepCount: 16, serverNowMs: 12_000, epoch: 2, restart: true });
    expect(c.anchorStep).toBe(0);
  });

  it('ungültiger Session-Stand → null', () => {
    expect(parseSharedClock({ playing: 'ja' })).toBeNull();
    expect(parseSharedClock(state())).toEqual(state());
  });
});

describe('v2SinkProcessor · Folgemodus (Nicht-Halter)', () => {
  it('Metronom klickt auf den Schlägen der gemeinsamen Phase, Betonung auf der Eins', () => {
    const { msgs, send, run, onsets } = make();
    send({ type: 'metronome', metronomeEnabled: true, metronomeVolume: 1, timeSignature: '4/4' });
    // Halter-Phase: am Frame 0 steht Position 2 (ein Achtel nach der Eins).
    send({ type: 'follow-transport', playing: true, bpm: 120, stepCount: 16, followPosition: 2, followFrame: 0, transportEpoch: 1 });
    send({ type: 'pattern', channel: 'channel1', steps: Array(16).fill(true) });
    run(0, Math.ceil((2.2 * SR) / Q));
    const pdc = v2MasteringLookaheadSamples(SR);
    // Schläge bei Position 4, 8, 12, 16 … = Frame (pos-2)*6000 (+ PDC).
    expect(onsets.slice(0, 4)).toEqual([12000, 36000, 60000, 84000].map((f) => f + pdc));
    // Kein zweiter Transport: Schritte nur als Anzeige des Folgens, fremde Muster bleiben still.
    expect(msgs.some((m) => (m.type === 'step' && m.follow !== true) || m.type === 'transport-started')).toBe(false);
  });

  it('Eins liegt auf der absoluten Taktgrenze (Position 16), auch bei Einstieg mitten im Takt', () => {
    // Count-in dient als Beobachter der Eins: done kommt auf der ersten Eins nach 4 Schlägen.
    const r = make();
    r.send({ type: 'follow-transport', playing: true, bpm: 120, stepCount: 16, followPosition: 10, followFrame: 0, transportEpoch: 1 });
    r.send({ type: 'count-in', countInBars: 1 });
    r.run(0, Math.ceil((5 * SR) / Q));
    const ci = r.msgs.filter((m) => m.type === 'count-in');
    const pdc = v2MasteringLookaheadSamples(SR);
    // Erste Eins = Position 16 → Frame 6*6000; 4 Schläge, dann Aufnahmestart auf Position 32.
    expect(ci.filter((m) => m.state === 'beat').map((m) => m.frame)).toEqual([36000, 60000, 84000, 108000].map((f) => f + pdc));
    expect(ci.find((m) => m.state === 'done')?.frame).toBe(132000 + pdc);
  });

  it('Count-in ohne Folger-Transport meldet no-transport; Stopp bricht ab', () => {
    const r = make();
    r.send({ type: 'count-in', countInBars: 1 });
    expect(r.msgs.at(-1)?.state).toBe('no-transport');
    r.send({ type: 'follow-transport', playing: true, bpm: 120, stepCount: 16, followPosition: 0, followFrame: 0, transportEpoch: 1 });
    r.send({ type: 'count-in', countInBars: 1 });
    r.run(0, 100);
    r.send({ type: 'follow-transport', playing: false, bpm: 120, stepCount: 16, followPosition: 0, followFrame: 0, transportEpoch: 1 });
    expect(r.msgs.at(-1)?.state).toBe('cancelled');
  });

  it('kleine Nachführungen (< 2 ms) springen nicht, große korrigieren', () => {
    const r = make();
    r.send({ type: 'metronome', metronomeEnabled: true, metronomeVolume: 1, timeSignature: '4/4' });
    r.send({ type: 'follow-transport', playing: true, bpm: 120, stepCount: 16, followPosition: 0, followFrame: 0, transportEpoch: 1 });
    r.run(0, 100);
    // 1 ms Abweichung: ignoriert.
    r.send({ type: 'follow-transport', playing: true, bpm: 120, stepCount: 16, followPosition: 100 * Q / 6000 + 0.008, followFrame: 100 * Q, transportEpoch: 1 });
    r.run(100 * Q, 600);
    const pdc = v2MasteringLookaheadSamples(SR);
    expect(r.onsets.slice(0, 4)).toEqual([0, 24000, 48000, 72000].map((f) => f + pdc));
  });
});

describe('audioEngine · Nicht-Halter', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('kann den Transport nicht starten; Folgen startet keinen Transport und schreibt nichts', async () => {
    const { audioEngine } = await import('../src/utils/audioEngine');
    const internals = audioEngine as unknown as { monitor: { isMainHolderActive(): boolean } };
    vi.spyOn(internals.monitor, 'isMainHolderActive').mockReturnValue(false);
    const start = vi.spyOn(audioEngine.v2LiveSink, 'startTransport');
    const publish = vi.fn();
    audioEngine.setSharedClockBridge({ publish, serverOffsetMs: () => 0 });
    await audioEngine.play();
    audioEngine.stop();
    audioEngine.setBpm(130);
    expect(audioEngine.getIsPlaying()).toBe(false);
    const follow = vi.spyOn(audioEngine.v2LiveSink, 'followTransport').mockReturnValue(true);
    vi.spyOn(audioEngine.v2LiveSink, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(audioEngine.v2LiveSink, 'currentContextFrame').mockReturnValue(4800);
    audioEngine.followSharedClock(state({ anchorServerMs: performance.now() }));
    expect(follow).toHaveBeenCalledTimes(1);
    expect(follow.mock.calls[0][0].playing).toBe(true);
    expect(start).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    audioEngine.setSharedClockBridge(null);
  });

  it('Halter folgt nicht (sein Pfad bleibt unverändert)', async () => {
    const { audioEngine } = await import('../src/utils/audioEngine');
    const internals = audioEngine as unknown as { monitor: { isMainHolderActive(): boolean } };
    vi.spyOn(internals.monitor, 'isMainHolderActive').mockReturnValue(true);
    const follow = vi.spyOn(audioEngine.v2LiveSink, 'followTransport');
    audioEngine.followSharedClock(state());
    expect(follow).not.toHaveBeenCalled();
  });
});
