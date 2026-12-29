/**
 * TODO 2.4 Paket A (A1–A3): Haupt-EQ im Main-Anteil des lokalen Monitors mit
 * den 10 SSOT-Bändern (`shared/eqBands.ts`); Cue-Anteil ohne EQ.
 */
import { describe, expect, it, vi } from 'vitest';
import { V2MonitorGraph, MONITOR_MASTER_EQ_SPECS } from '../src/core/audio/V2MonitorGraph';
import { V2SinkEngine } from '../src/core/audio/live/V2SinkEngine';
import { V2LiveSink } from '../src/core/audio/backends/V2LiveSink';
import { planMonitorRouting } from '../src/core/audio/monitorRouting';
import { EQ_BANDS, EQ_BAND_COUNT, sanitizeEqBandGains } from '../shared/eqBands';
import type { IAudioNode, IProcessingContext } from '../src/core/audio/types';

const SR = 48000;
const BLOCK = 128;
const flat = (): number[] => new Array(EQ_BAND_COUNT).fill(0);

/** Rendert `blocks` Blöcke eines Sinus auf channel1, liefert die letzten `keep` Blöcke als Kopie. */
function renderTone(graph: V2MonitorGraph, freq: number, blocks = 60, keep = 20) {
  const main: number[] = [];
  const cue: number[] = [];
  const monitor: number[] = [];
  for (let b = 0; b < blocks; b++) {
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) buf[i] = 0.05 * Math.sin((2 * Math.PI * freq * (b * BLOCK + i)) / SR);
    graph.setSourceBuffer('channel1', [buf]);
    const ctx: IProcessingContext = { sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR };
    const r = graph.render(ctx);
    if (b >= blocks - keep) {
      main.push(...(r.main?.[0] ?? new Float32Array(BLOCK)));
      cue.push(...(r.cue?.[0] ?? new Float32Array(BLOCK)));
      monitor.push(...(r.monitor?.[0] ?? new Float32Array(BLOCK)));
    }
  }
  return { main, cue, monitor };
}

const rms = (x: number[]): number => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));

/** Alle von `from` aus erreichbaren Knoten (über Ausgangsports). */
function reachable(from: IAudioNode, stopAt: IAudioNode): Set<IAudioNode> {
  const seen = new Set<IAudioNode>();
  const queue: IAudioNode[] = [from];
  while (queue.length) {
    const node = queue.shift()!;
    if (seen.has(node)) continue;
    seen.add(node);
    if (node === stopAt) continue;
    for (const out of node.outputs) for (const target of out.connections) queue.push(target.node);
  }
  return seen;
}

describe('TODO 2.4 A1 · Haupt-EQ im Monitor-Main-Weg', () => {
  it('nutzt exakt die 10 SSOT-Bänder (Frequenz, Güte, Typ)', () => {
    expect(MONITOR_MASTER_EQ_SPECS).toHaveLength(10);
    MONITOR_MASTER_EQ_SPECS.forEach((spec, i) => {
      expect(spec).toEqual({ id: `b${i}`, freq: EQ_BANDS[i].freq, q: EQ_BANDS[i].q, type: EQ_BANDS[i].type });
    });
    const graph = new V2MonitorGraph();
    expect([...graph.masterEq.bandGains.keys()]).toEqual(MONITOR_MASTER_EQ_SPECS.map((s) => s.id));
  });

  // TODO 3.5 (AGENTS.md #8): Reihenfolge wie Backend-Main – Makro 1/Build-up vor dem Haupt-EQ.
  it('Kette folgt Backend-Main: mainBus → masterDsp …, masterFx → masterEq → dspMONK-Kette → masterMONK → Master-Gain → masterDynamics', () => {
    const graph = new V2MonitorGraph();
    expect(graph.mainBus.outputs[0].connections.map((p) => p.node)).toEqual([graph.masterDsp]);
    expect(graph.masterFx.outputs[0].connections.map((p) => p.node)).toEqual([graph.masterEq]);
    // TODO 3.5 Lücke 4: Master-Gain wie Backend-Main zwischen EQ und Limiter-Stufe.
    expect(graph.masterEq.outputs[0].connections.map((p) => p.node)).toEqual([graph.dspSuite]);
    expect(graph.masterSuite.outputs[0].connections.map((p) => p.node)).toEqual([graph.masterOutputGain]);
    expect(graph.dspSuite.outputs[0].connections.map((p) => p.node)).toContain(graph.masterTone);
    expect(graph.masterTone.outputs[0].connections.map((p) => p.node)).toEqual([graph.masterSuite]);
    expect(graph.masterOutputGain.outputs[0].connections.map((p) => p.node)).toEqual([graph.masterDynamics]);
  });

  it('bei 0 dB bitgleich zu einem nie gesetzten EQ und ohne Zusatzlatenz', () => {
    const a = new V2MonitorGraph();
    const b = new V2MonitorGraph();
    const latency = b.mainLatencySamples;
    b.setMasterEqBands(flat());
    expect(b.mainLatencySamples).toBe(latency);
    expect(renderTone(b, 1000).main).toEqual(renderTone(a, 1000).main);
  });

  it('Band 5 (1 kHz Peaking) +12 dB hebt einen 1-kHz-Ton um ca. 12 dB an', () => {
    const ref = new V2MonitorGraph();
    const boosted = new V2MonitorGraph();
    const gains = flat();
    gains[5] = 12;
    expect(boosted.setMasterEqBands(gains)).toBe(true);
    const ratioDb = 20 * Math.log10(rms(renderTone(boosted, 1000).main) / rms(renderTone(ref, 1000).main));
    expect(ratioDb).toBeGreaterThan(11);
    expect(ratioDb).toBeLessThan(13);
  });
});

describe('TODO 2.4 A2 · master-eq-bands', () => {
  it('verwirft falsche Länge und nicht-finite Werte, klemmt auf ±24 dB', () => {
    const graph = new V2MonitorGraph();
    const good = flat();
    good[0] = 40;
    good[9] = -99;
    expect(graph.setMasterEqBands(good)).toBe(true);
    expect(graph.getMasterEqBands()[0]).toBe(24);
    expect(graph.getMasterEqBands()[9]).toBe(-24);
    const before = graph.getMasterEqBands();
    expect(graph.setMasterEqBands(flat().slice(0, 9))).toBe(false);
    expect(graph.setMasterEqBands([...flat(), 0])).toBe(false);
    const nan = flat();
    nan[3] = Number.NaN;
    expect(graph.setMasterEqBands(nan)).toBe(false);
    const inf = flat();
    inf[3] = Number.POSITIVE_INFINITY;
    expect(graph.setMasterEqBands(inf)).toBe(false);
    expect(sanitizeEqBandGains(['1', ...flat().slice(1)], new Array(10))).toBe(false);
    expect(sanitizeEqBandGains(null, new Array(10))).toBe(false);
    expect(graph.getMasterEqBands()).toEqual(before);
  });

  it('V2SinkEngine reicht die Gains an den Monitor-Graphen durch', () => {
    const engine = new V2SinkEngine(SR, BLOCK);
    const gains = flat().map((_, i) => i - 6);
    expect(engine.setMasterEqBands(gains)).toBe(true);
    expect(engine.studio.getMasterEqBands()).toEqual(gains);
    expect(engine.setMasterEqBands([1, 2, 3])).toBe(false);
    expect(engine.studio.getMasterEqBands()).toEqual(gains);
  });

  it('V2LiveSink.setMasterEqBand setzt ein SSOT-Band und lässt die übrigen stehen', () => {
    const sink = new V2LiveSink({ controlRing: false });
    const postMessage = vi.fn();
    (sink as unknown as { node: AudioWorkletNode | null }).node = { port: { postMessage } } as unknown as AudioWorkletNode;
    expect(sink.setMasterEqBands(flat().map(() => 1))).toBe(true);
    expect(sink.setMasterEqBand(5, 4)).toBe(true);
    expect(sink.setMasterEqBand(10, 4)).toBe(false);
    expect(sink.setMasterEqBand(-1, 4)).toBe(false);
    const sent = postMessage.mock.calls.map((c) => c[0]).filter((m) => m?.type === 'master-eq-bands');
    expect(sent.at(-1).gains).toEqual([1, 1, 1, 1, 1, 4, 1, 1, 1, 1]);
    expect(postMessage.mock.calls.some((c) => c[0]?.type === 'master-eq')).toBe(false);
  });

  it('V2LiveSink sendet master-eq-bands und spielt den letzten Stand beim Neuaufbau ein', () => {
    const sink = new V2LiveSink({ controlRing: false });
    const postMessage = vi.fn();
    (sink as unknown as { node: AudioWorkletNode | null }).node = { port: { postMessage } } as unknown as AudioWorkletNode;
    const gains = flat();
    gains[2] = 30;
    expect(sink.setMasterEqBands(gains)).toBe(true);
    expect(sink.setMasterEqBands([0, Number.NaN])).toBe(false);
    const sent = postMessage.mock.calls.map((c) => c[0]).filter((m) => m?.type === 'master-eq-bands');
    expect(sent).toHaveLength(1);
    expect(sent[0].gains[2]).toBe(24);
    postMessage.mockClear();
    sink.syncMasterChain();
    const resent = postMessage.mock.calls.map((c) => c[0]).filter((m) => m?.type === 'master-eq-bands');
    expect(resent).toHaveLength(1);
    expect(resent[0].gains).toEqual(sent[0].gains);
  });
});

describe('TODO 2.4 A3 · Cue-Weg ohne EQ', () => {
  it('cueBus → cuePdc → cueMonitorGain enthält keinen EQ-Knoten', () => {
    const graph = new V2MonitorGraph();
    expect(graph.cueBus.outputs[0].connections.map((p) => p.node)).toEqual([graph.cuePdc]);
    expect(graph.cuePdc.outputs[0].connections.map((p) => p.node)).toEqual([graph.cueMonitorGainNode]);
    const path = reachable(graph.cueBus, graph.monitorBus);
    expect(path.has(graph.masterEq)).toBe(false);
    for (const node of path) expect(node.type).not.toBe('eq');
  });

  it('EQ-Änderungen verändern den Cue-Anteil im Monitor nicht', () => {
    const cuePlan = planMonitorRouting({ source: 'MON', mon: 'MON1', baseMix: { channel1: 1 }, cueLevel: 1 });
    expect(cuePlan.mainMonitorGain).toBe(0);
    const ref = new V2MonitorGraph();
    ref.applyMonitorPlan(cuePlan);
    const eq = new V2MonitorGraph();
    eq.applyMonitorPlan(cuePlan);
    eq.setMasterEqBands(flat().map(() => 24));
    const a = renderTone(ref, 1000);
    const b = renderTone(eq, 1000);
    expect(rms(a.monitor)).toBeGreaterThan(0.005);
    expect(b.cue).toEqual(a.cue);
    expect(b.monitor).toEqual(a.monitor);
    // Gegenprobe: der Main-Anteil reagiert auf denselben EQ.
    expect(rms(b.main)).not.toBeCloseTo(rms(a.main), 3);
  });
});
