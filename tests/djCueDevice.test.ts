import { describe, expect, it, vi } from 'vitest';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { planMonitorRouting, type MonitorRoutingPlan } from '../src/core/audio/monitorRouting';
import { HeadphoneCueMixer } from '../src/core/audio/headphoneCueMix';
import { MonitorRoutingState, type MonitorRoutingDeps } from '../src/audio/monitorRoutingFacade';
import { DjCueDeviceController, type CueDeviceHandle } from '../src/audio/djCueDevice';
import type { V2LiveSink } from '../src/core/audio/backends/V2LiveSink';
import type { IProcessingContext } from '../src/core/audio/types';
import type { TrackType } from '../src/types';

// TODO G7: DJ-Cue auf eigenem Kopfhörerausgang (zweiter V2-Monitor-Ausgang).

const ctxAt = (b: number): IProcessingContext => ({ sampleRate: 48000, bufferSize: 128, quantum: 128 / 48000, currentTime: (b * 128) / 48000 });

function tone(freq: number, phase0 = 0): Float32Array {
  const out = new Float32Array(128);
  for (let i = 0; i < 128; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * freq * (phase0 + i)) / 48000);
  return out;
}

function rms(block: Float32Array[] | null): number {
  if (!block) return 0;
  let s = 0, n = 0;
  for (const ch of block) for (let i = 0; i < ch.length; i++) { s += ch[i] * ch[i]; n++; }
  return n ? Math.sqrt(s / n) : 0;
}

function pflPlan(pfl: TrackType[], headphoneCue?: { mix: number; gain: number }): MonitorRoutingPlan {
  const baseMix = Object.fromEntries((['channel1', 'channel2', 'channel3', 'channel4', 'channel5', 'channel6', 'channel7', 'channel8'] as TrackType[])
    .map((t) => [t, pfl.includes(t) ? 1 : 0]));
  return { ...planMonitorRouting({ source: 'MAIN', mon: 'MON1', baseMix, cueLevel: 1 }), ...(headphoneCue ? { headphoneCue } : {}) };
}

/** Rendert N Blöcke mit zwei Tönen (ch1 cue, ch2 nicht) und sammelt Monitor/Kopfhörer. */
function run(graph: V2MonitorGraph, blocks: number) {
  const mon: number[] = [];
  const hp: number[][] = [];
  for (let b = 0; b < blocks; b++) {
    graph.setSourceBuffer('channel1', [tone(1000, b * 128)]);
    graph.setSourceBuffer('channel2', [tone(150, b * 128)]);
    const r = graph.render(ctxAt(b));
    mon.push(...r.monitor![0], ...r.monitor![1]);
    hp.push([...r.headphone![0]]);
  }
  return { mon, hp };
}

describe('G7 · Kopfhörer-Cue-Ausgang im V2-Monitor', () => {
  it('Main-Monitorausgang ist mit und ohne Kopfhörerausgang bitgleich', () => {
    const a = new V2MonitorGraph();
    const b = new V2MonitorGraph();
    a.applyMonitorPlan(pflPlan(['channel1']));
    b.applyMonitorPlan(pflPlan(['channel1'], { mix: 0.3, gain: 0.9 }));
    const ra = run(a, 20);
    const rb = run(b, 20);
    expect(rb.mon.length).toBe(ra.mon.length);
    for (let i = 0; i < ra.mon.length; i++) expect(Object.is(rb.mon[i], ra.mon[i])).toBe(true);
    // ohne Freigabe ist der Kopfhörer still
    expect(ra.hp.flat().every((v) => v === 0)).toBe(true);
    expect(rb.hp.flat().some((v) => v !== 0)).toBe(true);
  });

  it('Cue-Bus im Kopfhörer enthält nur gecuete Kanäle (mix 0)', () => {
    const g = new V2MonitorGraph();
    g.applyMonitorPlan(pflPlan(['channel1'], { mix: 0, gain: 1 }));
    // nur channel2 spielt (nicht gecuet) → Kopfhörer still
    for (let b = 0; b < 20; b++) { g.setSourceBuffer('channel1', [new Float32Array(128)]); g.setSourceBuffer('channel2', [tone(150, b * 128)]); g.render(ctxAt(b)); }
    expect(rms(g.headphoneOutput)).toBe(0);
    // channel1 gecuet → hörbar
    for (let b = 20; b < 40; b++) { g.setSourceBuffer('channel1', [tone(1000, b * 128)]); g.setSourceBuffer('channel2', [new Float32Array(128)]); g.render(ctxAt(b)); }
    expect(rms(g.headphoneOutput)).toBeGreaterThan(0.05);
  });

  it('Cue/Mix-Regler: 0 = nur Cue, 1 = nur Main, Pegel skaliert', () => {
    const m = new HeadphoneCueMixer(128);
    const cue = [new Float32Array(128).fill(0.5), new Float32Array(128).fill(0.5)];
    const main = [new Float32Array(128).fill(0.2), new Float32Array(128).fill(0.2)];
    m.setTarget({ mix: 0, gain: 1 });
    m.render(cue, main, 128);
    expect(m.render(cue, main, 128)[0][64]).toBeCloseTo(0.5, 6);
    m.setTarget({ mix: 1, gain: 1 });
    m.render(cue, main, 128);
    expect(m.render(cue, main, 128)[1][10]).toBeCloseTo(0.2, 6);
    m.setTarget({ mix: 0.5, gain: 0.5 });
    m.render(cue, main, 128);
    expect(m.render(cue, main, 128)[0][0]).toBeCloseTo(0.25 * 0.5 + 0.25 * 0.2, 6);
    m.setTarget({ mix: Number.NaN, gain: 1 });
    expect(m.weights).toEqual({ cue: 0.25, main: 0.25 });
    m.setTarget(null);
    m.render(cue, main, 128);
    expect(m.render(cue, main, 128)[0].every((v) => v === 0)).toBe(true);
  });

  it('nur der Mixer-Halter bekommt den Kopfhörer-Cue; Booth hört dann nur Main', () => {
    const setMonitorRouting = vi.fn();
    const sink = { isConnected: true, setMonitorRouting } as unknown as V2LiveSink;
    const deps: MonitorRoutingDeps = { getSink: () => sink, ensureInitialized: vi.fn(), getCount: () => 4 };
    const m = new MonitorRoutingState(deps);
    m.setChannelPfl('channel3', true);
    m.setCueDevice({ mix: 0.2, gain: 0.7 });
    let plan = setMonitorRouting.mock.calls.at(-1)![0] as MonitorRoutingPlan;
    expect(plan.headphoneCue).toEqual({ mix: 0.2, gain: 0.7 });
    expect(plan.cueGain).toBe(0);
    expect(plan.mainMonitorGain).toBe(1);
    expect(plan.cueTracks.channel3).toBe(1);
    expect(plan.cueTracks.channel1).toBe(0);
    m.setMainHolderActive(false);
    m.setMonitorSource('MIX', 'MON1', ['channel2']);
    plan = setMonitorRouting.mock.calls.at(-1)![0] as MonitorRoutingPlan;
    expect(plan.headphoneCue).toBeUndefined();
    expect(plan.source).toBe('MIX');
    m.setMainHolderActive(true);
    m.setCueDevice(null);
    plan = setMonitorRouting.mock.calls.at(-1)![0] as MonitorRoutingPlan;
    expect(plan.headphoneCue).toBeUndefined();
  });
});

function makeController(opts: { holder?: boolean; fail?: Set<string> } = {}) {
  const ctx = { id: 'ctx' } as unknown as AudioContext;
  const live = new Set<CueDeviceHandle>();
  let target: AudioNode | null = null;
  const sink = {
    getAudioContext: () => ctx,
    isConnected: true,
    setCueOutput: vi.fn((t: AudioNode | null) => { target = t; return true; }),
  };
  const setCueDevice = vi.fn();
  let holder = opts.holder ?? true;
  const ctl = new DjCueDeviceController({
    sink: sink as unknown as Pick<V2LiveSink, 'getAudioContext' | 'isConnected' | 'setCueOutput'>,
    setCueDevice,
    isMixerHolder: () => holder,
    createDevice: async (_c, id) => {
      if (opts.fail?.has(id)) throw new Error('NotFoundError');
      const d: CueDeviceHandle = { destination: { id } as unknown as AudioNode, dispose: vi.fn(() => { live.delete(d); }) };
      live.add(d);
      return d;
    },
  });
  return { ctl, live, sink, setCueDevice, getTarget: () => target, setHolder: (h: boolean) => { holder = h; } };
}

describe('G7 · DJ-Cue-Gerät (Controller)', () => {
  it('legt den Cue auf das Gerät und meldet das aktive Gerät', async () => {
    const t = makeController();
    const seen: (string | null)[] = [];
    t.ctl.subscribe((id) => seen.push(id));
    expect(await t.ctl.start('hp1')).toEqual({ deviceId: 'hp1' });
    expect(t.ctl.activeDeviceId).toBe('hp1');
    expect(t.getTarget()).toEqual({ id: 'hp1' });
    expect(t.setCueDevice).toHaveBeenLastCalledWith({ mix: 0, gain: 0.8 });
    t.ctl.setMix({ mix: 0.6, gain: 2 });
    expect(t.setCueDevice).toHaveBeenLastCalledWith({ mix: 0.6, gain: 1 });
    expect(seen).toEqual(['hp1']);
  });

  it('Gerätewegfall/Fehler → Rückfall auf Standard (Cue im Monitor-Mix)', async () => {
    const t = makeController({ fail: new Set(['gone']) });
    await t.ctl.start('hp1');
    const r = await t.ctl.start('gone');
    expect(r.deviceId).toBeNull();
    expect(r.fallbackError).toContain('NotFoundError');
    expect(t.ctl.activeDeviceId).toBeNull();
    expect(t.getTarget()).toBeNull();
    expect(t.setCueDevice).toHaveBeenLastCalledWith(null);
    expect(t.live.size).toBe(0);
    await t.ctl.start('hp1');
    t.ctl.stop(); // Gerät verschwunden → UI ruft stop()
    expect(t.getTarget()).toBeNull();
    expect(t.live.size).toBe(0);
  });

  it('nur Mixer-Halter: Nicht-Halter bekommt keinen Kopfhörer-Cue', async () => {
    const t = makeController({ holder: false });
    const r = await t.ctl.start('hp1');
    expect(r.deviceId).toBeNull();
    expect(t.sink.setCueOutput).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'hp1' }));
    expect(t.setCueDevice).not.toHaveBeenCalledWith(expect.objectContaining({ mix: expect.any(Number) }));
    expect(t.live.size).toBe(0);
  });

  it('50× Umschalten ohne Wachstum', async () => {
    const t = makeController();
    for (let i = 0; i < 50; i++) {
      await t.ctl.start(i % 2 ? 'hp1' : 'hp2');
      if (i % 3 === 0) t.ctl.stop();
    }
    expect(t.live.size).toBeLessThanOrEqual(1);
    t.ctl.stop();
    expect(t.live.size).toBe(0);
    expect(t.getTarget()).toBeNull();
  });
});
