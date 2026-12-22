// @vitest-environment node
/**
 * Ausgang ohne SharedArrayBuffer (iPhone vor dem 22.12.2026): Der Prozessor brach im Konstruktor ab,
 * das Gerät blieb stumm. Er muss laufen und die Messwerte dann als Kopien schicken.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { METER_LAYOUT } from '../src/core/audio/live/V2Meters';

type Message = { type: string; values?: Float32Array };
type Processor = { port: { onmessage: ((e: { data: unknown }) => void) | null }; process(i: Float32Array[][], o: Float32Array[][]): boolean };
let Ctor: new () => Processor;
const sent: Message[] = [];

beforeEach(async () => {
  vi.resetModules();
  sent.length = 0;
  vi.stubGlobal('SharedArrayBuffer', undefined);
  vi.stubGlobal('sampleRate', 48_000);
  vi.stubGlobal('currentFrame', 0);
  vi.stubGlobal('currentTime', 0);
  vi.stubGlobal('AudioWorkletProcessor', class { port = { onmessage: null, postMessage: (m: Message) => sent.push(structuredClone(m)) }; });
  vi.stubGlobal('registerProcessor', (_name: string, ctor: typeof Ctor) => { Ctor = ctor; });
  await import('../src/audio/worklets/v2SinkProcessor.ts');
});
afterEach(() => vi.unstubAllGlobals());

it('gibt Ton aus und schickt Messwerte als Kopie', () => {
  const sink = new Ctor();
  sink.port.onmessage?.({ data: { type: 'test-tone', active: true, freq: 440, amplitude: 0.5 } });
  let peak = 0;
  for (let block = 0; block < 200; block++) {
    const out = [new Float32Array(128), new Float32Array(128)];
    sink.process([], [out]);
    for (const v of out[0]) peak = Math.max(peak, Math.abs(v));
  }
  expect(peak).toBeGreaterThan(0.05);
  const copies = sent.filter((m) => m.type === 'meter-copy');
  expect(sent.some((m) => m.type === 'meter-sab')).toBe(false);
  // 200 Blöcke = 0,53 s, rund 30 Kopien je Sekunde.
  expect(copies.length).toBeGreaterThanOrEqual(14);
  expect(copies.length).toBeLessThanOrEqual(20);
  expect(copies.at(-1)!.values![METER_LAYOUT.PEAK_L]).toBeGreaterThan(0.05);
});
