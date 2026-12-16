/**
 * TODO 3.5: DJ-Kanalfilter – Monitor (`DjChannelFilterNode`) rechnet wie Backend-Main
 * (`SmoothedSwitchFilter` je Quelle in `server/backendMainProcessors.ts`).
 * Bitgleich gegen dieselbe Klasse auf Float32-Puffern; gegen den Backend-Weg mit
 * Float64-Kanälen innerhalb der bestehenden Makro-1-Toleranz 1e-6.
 */
import { describe, expect, it } from 'vitest';
import { DjChannelFilterNode } from '../src/core/audio/nodes/djChannelFilterNode';
import { SmoothedSwitchFilter } from '../src/core/dsp/smoothedSwitchFilter';
import { djFilterSetting } from '../src/core/dsp/djChannelFilter';
import type { IProcessingContext } from '../src/core/audio/types';

const SR = 48000;
const N = 128;
const BLOCKS = 240;
const ctx = (k: number): IProcessingContext => ({ sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: (k * N) / SR });

/** Reglerverlauf: Mitte → Tiefpass-Sweep → Typwechsel auf Hochpass → zurück in die Mitte. */
function knob(k: number): number {
  if (k < 20) return 0;
  if (k < 80) return -0.1 - (k - 20) * 0.012;
  if (k < 140) return 0.7 - (k - 80) * 0.004;
  if (k < 200) return 0.3;
  return 0;
}

function input(k: number): [Float32Array, Float32Array] {
  const l = new Float32Array(N), r = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const t = (k * N + i) / SR;
    l[i] = 0.3 * Math.sin(2 * Math.PI * 80 * t) + 0.2 * Math.sin(2 * Math.PI * 6000 * t);
    r[i] = 0.25 * Math.sin(2 * Math.PI * 300 * t + 0.4) + 0.15 * Math.sin(2 * Math.PI * 11000 * t);
  }
  return [l, r];
}

function runMonitor(): Float32Array[] {
  const node = new DjChannelFilterNode('parity');
  const port = { buffer: null as Float32Array[] | null };
  (node.inputs[0] as unknown as { connections: unknown[] }).connections = [port];
  const out = [new Float32Array(N * BLOCKS), new Float32Array(N * BLOCKS)];
  for (let k = 0; k < BLOCKS; k++) {
    port.buffer = input(k);
    node.setValue(knob(k));
    node.process(ctx(k));
    const b = node.outputs[0].buffer!;
    out[0].set(b[0], k * N); out[1].set(b[1], k * N);
  }
  return out;
}

function runReference<T extends Float32Array | Float64Array>(make: (n: number) => T): T[] {
  const f = new SmoothedSwitchFilter(SR);
  const l = make(N), r = make(N);
  const out = [make(N * BLOCKS), make(N * BLOCKS)];
  for (let k = 0; k < BLOCKS; k++) {
    const [il, ir] = input(k);
    for (let i = 0; i < N; i++) { l[i] = il[i]; r[i] = ir[i]; }
    const s = djFilterSetting(knob(k));
    f.process(l, r, N, s.kind, s.frequency);
    out[0].set(l, k * N); out[1].set(r, k * N);
  }
  return out;
}

const maxDiff = (a: ArrayLike<number>[], b: ArrayLike<number>[]): number => {
  let m = 0;
  for (let c = 0; c < 2; c++) for (let i = 0; i < a[c].length; i++) m = Math.max(m, Math.abs(a[c][i] - b[c][i]));
  return m;
};

describe('TODO 3.5: DJ-Kanalfilter Monitor ↔ Backend-Main', () => {
  it('bitgleich zur gemeinsamen Klasse auf Float32-Puffern (Sweep, Typwechsel, Rückkehr in den Bypass)', () => {
    const mon = runMonitor();
    const ref = runReference((n) => new Float32Array(n));
    expect(maxDiff(mon, ref)).toBe(0);
  });

  it('gegen den Backend-Weg (Float64-Kanäle) innerhalb 1e-6', () => {
    const mon = runMonitor();
    const be = runReference((n) => new Float64Array(n));
    expect(maxDiff(mon, be)).toBeLessThan(1e-6);
    // Der Filter wirkt tatsächlich (sonst wäre die Parität trivial).
    const dry = [new Float32Array(N * BLOCKS), new Float32Array(N * BLOCKS)];
    for (let k = 0; k < BLOCKS; k++) { const [l, r] = input(k); dry[0].set(l, k * N); dry[1].set(r, k * N); }
    expect(maxDiff(mon, dry)).toBeGreaterThan(0.05);
  });

  it('nach der Ausblend-Rampe wieder bitgleicher Bypass (Eingangspuffer durchgereicht)', () => {
    const node = new DjChannelFilterNode('bypass');
    const port = { buffer: null as Float32Array[] | null };
    (node.inputs[0] as unknown as { connections: unknown[] }).connections = [port];
    node.setValue(-0.5);
    for (let k = 0; k < 10; k++) { port.buffer = input(k); node.process(ctx(k)); }
    node.setValue(0);
    port.buffer = input(10); node.process(ctx(10));
    expect(node.outputs[0].buffer).not.toBe(port.buffer); // 5-ms-Rampe läuft noch
    for (let k = 11; k < 15; k++) { port.buffer = input(k); node.process(ctx(k)); }
    expect(node.outputs[0].buffer).toBe(port.buffer);
  });
});
