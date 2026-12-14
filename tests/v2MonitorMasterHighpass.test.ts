/**
 * TODO Makro 1–3: Master-Hochpass im lokalen V2-Monitor (Makro 1, v > 0).
 */
import { describe, expect, it, vi } from 'vitest';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { MasterHighpassNode } from '../src/core/audio/nodes/masterHighpassNode';
import { V2LiveSink } from '../src/core/audio/backends/V2LiveSink';
import { filterMacro } from '../src/core/mixer/macroCurves';
import type { IProcessingContext } from '../src/core/audio/types';

const SR = 48000;
const BLOCK = 128;

function runNode(node: MasterHighpassNode, signal: (n: number) => number, blocks: number, onBlock?: (b: number) => void) {
  const out: number[] = [];
  for (let b = 0; b < blocks; b++) {
    onBlock?.(b);
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) buf[i] = signal(b * BLOCK + i);
    // Eingang direkt setzen (ohne Graph), wie BaseNode.inputBuffer ihn liest.
    (node as unknown as { inputBuffer: () => Float32Array[] }).inputBuffer = () => [buf];
    const ctx: IProcessingContext = { sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR };
    node.process(ctx);
    out.push(...node.outputs[0].buffer![0]);
  }
  return out;
}

const tone = (f: number) => (n: number) => 0.5 * Math.sin((2 * Math.PI * f * n) / SR);
const rms = (x: number[]) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);

function renderGraph(graph: V2MonitorGraph, freq: number, blocks = 120, keep = 40) {
  const main: number[] = [];
  for (let b = 0; b < blocks; b++) {
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) buf[i] = 0.05 * Math.sin((2 * Math.PI * freq * (b * BLOCK + i)) / SR);
    graph.setSourceBuffer('channel1', [buf]);
    const ctx: IProcessingContext = { sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR };
    const r = graph.render(ctx);
    if (b >= blocks - keep) main.push(...(r.main?.[0] ?? new Float32Array(BLOCK)));
  }
  return main;
}

describe('Makro 1 · Master-Hochpass im V2-Monitor', () => {
  it('Makro +1 (2 kHz) dämpft 50 Hz stark und lässt 5 kHz durch', () => {
    const hp = filterMacro(1);
    expect(hp).toEqual({ kind: 'highpass', cutoffHz: expect.closeTo(2000, 6) });
    const cutoff = hp.kind === 'highpass' ? hp.cutoffHz : 0;

    const ref50 = rms(renderGraph(new V2MonitorGraph(SR, BLOCK), 50));
    const ref5k = rms(renderGraph(new V2MonitorGraph(SR, BLOCK), 5000));
    const g50 = new V2MonitorGraph(SR, BLOCK);
    g50.setMasterDsp(20000, 0.5, 0, 0, cutoff);
    const g5k = new V2MonitorGraph(SR, BLOCK);
    g5k.setMasterDsp(20000, 0.5, 0, 0, cutoff);
    const db50 = 20 * Math.log10(rms(renderGraph(g50, 50)) / ref50);
    const db5k = 20 * Math.log10(rms(renderGraph(g5k, 5000)) / ref5k);
    expect(db50).toBeLessThan(-40);
    expect(Math.abs(db5k)).toBeLessThan(1);
  });

  it('Bypass (20 Hz / aus) ist bitgleich und reicht den Puffer durch', () => {
    const node = new MasterHighpassNode('hp');
    node.setFrequency(20);
    expect(node.isBypassed()).toBe(true);
    const input = tone(440);
    const out = runNode(node, input, 4);
    out.forEach((v, n) => expect(v).toBe(Math.fround(input(n))));

    const off = new V2MonitorGraph(SR, BLOCK);
    const on = new V2MonitorGraph(SR, BLOCK);
    on.setMasterDsp(20000, 0.5, 0, 0, 20);
    expect(renderGraph(on, 440)).toEqual(renderGraph(off, 440));
  });

  it('Rückkehr auf 20 Hz gleitet aus und landet wieder im Bypass', () => {
    const node = new MasterHighpassNode('hp');
    node.setFrequency(1000);
    runNode(node, tone(440), 20);
    expect(node.isBypassed()).toBe(false);
    node.setFrequency(20);
    runNode(node, tone(440), 200);
    expect(node.isBypassed()).toBe(true);
  });

  it('Parameterwechsel erzeugt keine Sprünge (geglättet)', () => {
    const f = 3000;
    const node = new MasterHighpassNode('hp');
    // Max. Sample-Differenz eines 3-kHz-Tons der Amplitude 0,5: 2π·f/SR·0,5 ≈ 0,196.
    const natural = 2 * Math.PI * f / SR * 0.5;
    const out = runNode(node, tone(f), 200, (b) => {
      if (b === 10) node.setFrequency(2000);
      if (b === 60) node.setFrequency(200);
      if (b === 100) node.setFrequency(2000);
      if (b === 150) node.setFrequency(20);
    });
    let maxStep = 0;
    for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
    expect(maxStep).toBeLessThan(natural * 1.1);
  });

  it('nutzt die bestehende master-dsp-Nachricht und behält den Hochpass beim DSP-Rack', () => {
    const sink = new V2LiveSink();
    const post = vi.spyOn(sink as unknown as { post: (m: unknown) => boolean }, 'post').mockReturnValue(true);
    sink.setMasterDsp(20000, 0.5, 0, 0, 1500);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'master-dsp', highpass: 1500 }));
    sink.setMasterDsp(8000, 0.4, 0.2, 0.1);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'master-dsp', cutoff: 8000, highpass: 1500 }));
  });
});
