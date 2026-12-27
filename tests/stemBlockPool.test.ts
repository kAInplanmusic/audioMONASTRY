// @vitest-environment node
/**
 * TODO J5: Stem-Abgriff mit Blockpool – Kanäle, die erst nach dem
 * Scharfschalten klingen, sind im Paket; der Speicher folgt den klingenden
 * Kanälen statt acht voller Ringe. Zweiter Teil mit echtem v2SinkProcessor
 * hinter `V2LiveSink` (nur die Browser-Knoten sind Attrappen).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { STEM_CAPTURE_STATE, StemCaptureRing } from '../src/core/capture/stemCaptureRing';
import { V2LiveSink } from '../src/core/audio/backends/V2LiveSink';

const SR = 48000;
const N = 128;
const stereo = (v: number): Float32Array[] => [new Float32Array(N).fill(v), new Float32Array(N).fill(-v)];

/** Schreibt `quanta` Render-Quanten; `level(c, q)` = Pegel, 0 = stiller Kanal. */
function render(ring: StemCaptureRing, from: number, quanta: number, level: (c: number, q: number) => number): void {
  for (let q = from; q < from + quanta; q++) {
    const at = ring.beginBlock(q * N, N);
    for (let c = 0; c < ring.channelCount; c++) ring.writeChannel(c, at, stereo(level(c, q)), N);
    ring.commitBlock(at, N);
  }
}

describe('J5 Blockpool', () => {
  const pool = { blockFrames: 4 * N, reserveBlocks: 4, growBlocks: 2 };

  it('Kanal, der erst nach dem Scharfschalten klingt, liegt sample-genau im Take', () => {
    const ring = StemCaptureRing.create(8, 64 * N, null, pool);
    // Kanal 1 ab Quantum 0, Kanal 7 erst ab Quantum 9 (mitten im dritten Abschnitt).
    render(ring, 0, 16, (c, q) => (c === 0 ? 0.5 : c === 6 && q >= 9 ? 0.25 : 0));
    expect(ring.usedBlocks).toBe(4); // 3× Kanal 1, 1× Kanal 7 – der vierte Abschnitt braucht growPool
    ring.stop();
    const d = ring.read();
    expect(d.frames).toBe(12 * N); // Vorrat leer: Take endet vor dem unvollständigen Quantum
    expect(d.full).toBe(true);

    const grown = StemCaptureRing.create(8, 64 * N, null, pool);
    for (let q = 0; q < 16; q++) {
      while (grown.growPool(4)) { /* Main-Thread legt nach */ }
      render(grown, q, 1, (c, k) => (c === 0 ? 0.5 : c === 6 && k >= 9 ? 0.25 : 0));
    }
    grown.stop();
    const g = grown.read();
    expect(g.frames).toBe(16 * N);
    expect(g.full).toBe(false);
    expect(g.sourceChannels).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const [l, r] = g.channels[6];
    expect(l.indexOf(0.25)).toBe(9 * N);
    expect(l.subarray(9 * N).every((v) => v === 0.25)).toBe(true);
    expect(r.subarray(9 * N).every((v) => v === -0.25)).toBe(true);
    expect(g.channels[0][0].every((v) => v === 0.5)).toBe(true);
    // Stille Kanäle: ein gemeinsames Array, keine eigenen Kopien.
    expect(g.channels[1][0]).toBe(g.channels[5][1]);
    expect(g.channels[1][0].every((v) => v === 0)).toBe(true);
  });

  it('Quantum über eine Abschnittsgrenze landet lückenlos', () => {
    const ring = StemCaptureRing.create(1, 1000, null, { blockFrames: 100, reserveBlocks: 10, growBlocks: 1 });
    for (let q = 0; q < 7; q++) {
      const at = ring.beginBlock(q * N, N);
      ring.writeChannel(0, at, [Float32Array.from({ length: N }, (_, i) => q * N + i + 1)], N);
      ring.commitBlock(at, N);
    }
    ring.stop();
    const [l] = ring.read().channels[0];
    expect(l.length).toBe(7 * N);
    expect(l.every((v, i) => v === i + 1)).toBe(true);
  });

  it('Speicher bei 96 kHz: folgt den klingenden Kanälen, höchstens alle acht über 60 s', () => {
    const rate = 96000;
    const reserve = 32;
    const make = () => StemCaptureRing.create(8, 60 * rate, null, { blockFrames: rate, reserveBlocks: reserve, growBlocks: 8 });
    const MB = 1e6;
    const run = (channels: number): number => {
      const ring = make();
      expect(ring.poolBytes / MB).toBeCloseTo(24.576, 3); // 4 s × 8 Kanäle beim Scharfschalten
      const one = [Float32Array.of(0.5)];
      // Ein Frame je Sekunde genügt, um den Abschnitt zu belegen (gleiche Tabelle, weniger Rechenzeit).
      for (let s = 0; s < 60; s++) {
        while (ring.growPool(reserve)) { /* nachlegen */ }
        for (let c = 0; c < channels; c++) ring.writeChannel(c, s * rate, one, 1);
        ring.commitBlock(s * rate, rate);
      }
      expect(ring.usedBlocks).toBe(channels * 60);
      return ring.poolBytes / MB;
    };
    expect(run(2)).toBeLessThan(125); // 92 MB Audio + Vorrat
    expect(run(8)).toBeLessThanOrEqual(368.64); // wie acht volle Ringe, nie mehr
  });

  it('nach stop() wird nichts mehr nachgelegt; falsches Poolstück wird abgelehnt', () => {
    const ring = StemCaptureRing.create(8, 64 * N, null, pool);
    expect(() => ring.addChunk(new SharedArrayBuffer(8))).toThrow();
    ring.stop();
    expect(ring.growPool(99)).toBeNull();
    expect(ring.state).toBe(STEM_CAPTURE_STATE.STOPPED);
  });
});

interface Proc {
  port: { onmessage: ((e: { data?: unknown }) => void) | null; postMessage: (m: unknown) => void };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}
let Processor: (new () => Proc) | null = null;

describe('J5 V2LiveSink + echter v2SinkProcessor', () => {
  beforeAll(async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.sampleRate = SR; g.currentFrame = 0; g.currentTime = 0;
    g.AudioWorkletProcessor = class { port = { onmessage: null, postMessage: () => {} }; };
    g.registerProcessor = (_n: string, ctor: new () => Proc) => { Processor = ctor; };
    await import('../src/audio/worklets/v2SinkProcessor.ts');
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('Synth auf Kanal 4 erst 6 s nach dem Scharfschalten: im Take, Monitor bitgleich', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    const tapped = new Processor!();
    const plain = new Processor!();
    vi.stubGlobal('AudioWorkletNode', class {
      port = { postMessage: (m: unknown) => tapped.port.onmessage?.({ data: m }), addEventListener: vi.fn(), removeEventListener: vi.fn(), start: vi.fn(), onmessage: null };
      connect() {} disconnect() {} addEventListener() {} removeEventListener() {}
    });
    const ctx = { sampleRate: SR, currentTime: 0, destination: {}, audioWorklet: { addModule: async () => undefined } } as unknown as AudioContext;
    const sink = new V2LiveSink();
    expect(await sink.connect(ctx)).toBe(true);
    vi.useFakeTimers();
    expect(sink.armStemCapture(60)).not.toBeNull();

    const late = Math.round((6 * SR) / N);
    const total = late + 400;
    for (let q = 0; q < total; q++) {
      const g = globalThis as unknown as Record<string, number>;
      g.currentFrame = q * N; g.currentTime = (q * N) / SR;
      if (q === late) {
        const trig = { type: 'synth-trigger', channel: 'channel4', velocity: 0.8 };
        tapped.port.onmessage?.({ data: trig }); plain.port.onmessage?.({ data: trig });
      }
      if (q % 94 === 0) vi.advanceTimersByTime(250);
      const a = [[new Float32Array(N), new Float32Array(N)]], b = [[new Float32Array(N), new Float32Array(N)]];
      tapped.process([], a); plain.process([], b);
      if (q >= late - 1) expect(a).toEqual(b);
    }
    const d = sink.stopStemCapture()!;
    expect(d.frames).toBe(total * N);
    expect(d.full).toBe(false);
    const first = d.channels[3][0].findIndex((v) => v !== 0);
    expect(first).toBeGreaterThanOrEqual(late * N);
    expect(first).toBeLessThan((late + 4) * N);
    expect(sink.stemCaptureArmed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    sink.disconnect();
  });
});
