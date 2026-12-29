/**
 * Betreiber 2026-12-29: Die Mastering-Ketten von masterMONK und dspMONK laufen in Backend-Main,
 * Monitor und Export mit derselben Rechnung; masterMONK-EQ an = eqMONK überall umgangen.
 */
import { describe, expect, it } from 'vitest';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { monitorSourceDspState } from '../src/core/audio/monitorSendState';
import { MasterSuiteStage } from '../src/core/dsp/masterSuite';
import { DSP_MAX_FILTERS } from '../src/core/dsp/masterSuiteSettings';
import { masterMainParameters } from '../src/core/dsp/loudnessFollow';
import { MasterPluginAdapter } from '../src/plugins/adapters/MasterPluginAdapter';
import { DspPluginAdapter } from '../src/plugins/adapters/DspPluginAdapter';
import { sessionBounceSnapshots } from '../src/plugins/bounceSettings';
import { EQ_BANDS } from '../shared/eqBands';

const SR = 48000, N = SR / 2, BLOCK = 480;
const MASTER_SUITE = {
  eq: { on: true, gains: [3, 0, -2, 0, 0, 0, 1, 0, 2, 0, 0, -3, 0, 0, 4] }, sat: { on: true, drive: 6, exciter: 0.4 },
  mb: { on: true, bands: [{ threshold: -30, ratio: 3 }, {}, { gain: 2 }] }, comp: { on: true, threshold: -24, ratio: 3 }, stereo: { on: true, width: 1.4, monoHz: 120, depth: 0.3 },
};
const DSP_SUITE = { filters: [{ type: 'highpass', freq: 40, q: 0.7, slope: 24 }, { type: 'peaking', freq: 900, gain: -4, q: 2 }], limiter: { on: true, gain: 3, ceiling: -6 } };
const LIMITER_OFF = { limiter: { active: false } };
const input = (): [Float32Array, Float32Array] => {
  const l = new Float32Array(N), r = new Float32Array(N);
  for (let i = 0; i < N; i++) { const t = i / SR; l[i] = 0.2 * Math.sin(2 * Math.PI * 70 * t) + 0.1 * Math.sin(2 * Math.PI * 1100 * t); r[i] = 0.2 * Math.sin(2 * Math.PI * 70 * t) + 0.1 * Math.sin(2 * Math.PI * 5000 * t + 1); }
  return [l, r];
};
const master = (suite: unknown) => masterMainParameters({ suite, backendMain: LIMITER_OFF });

function backend(snapshot: Record<string, unknown>): { l: Float32Array; r: Float32Array; report: BackendMainProcessors['lastReport'] } {
  const p = new BackendMainProcessors(SR), x = input(), l = new Float32Array(N), r = new Float32Array(N);
  for (let s = 0; s < N; s += BLOCK) {
    const block = new Float32Array(BLOCK * 2);
    for (let i = 0; i < BLOCK; i++) { block[2 * i] = x[0][s + i]; block[2 * i + 1] = x[1][s + i]; }
    const y = p.process(new Map([['song', block]]), snapshot as never);
    for (let i = 0; i < BLOCK; i++) { l[s + i] = y[2 * i]; r[s + i] = y[2 * i + 1]; }
  }
  return { l, r, report: p.lastReport };
}
const reference = (): [Float64Array, Float64Array] => {
  const x = input(), c: [Float64Array, Float64Array] = [Float64Array.from(x[0]), Float64Array.from(x[1])];
  const d = new MasterSuiteStage(SR, 2, DSP_MAX_FILTERS), m = new MasterSuiteStage(SR);
  d.configure(true, DSP_SUITE); m.configure(true, MASTER_SUITE);
  for (let s = 0; s < N; s += BLOCK) { const b = c.map((ch) => ch.subarray(s, s + BLOCK)); d.process(b, BLOCK); m.process(b, BLOCK); }
  return c;
};
const diff = (a: ArrayLike<number>, b: ArrayLike<number>, shift = 0): number => { let m = 0; for (let i = N / 4; i < N - shift; i++) m = Math.max(m, Math.abs(a[i + shift] - b[i])); return m; };
const cfg = (parameters: Record<string, unknown>, active = true) => ({ active, epoch: 1, parameters });

describe('Mastering-Ketten: eine Rechnung in allen Wegen', () => {
  it('Backend-Main = dspMONK-Kette, danach masterMONK-Kette', () => {
    const want = reference(), got = backend({ dsp: cfg({ suite: DSP_SUITE, targets: [] }), master: cfg(master(MASTER_SUITE)) });
    expect(diff(got.l, want[0])).toBeLessThan(1e-6);
    expect(diff(got.r, want[1])).toBeLessThan(1e-6);
    expect(got.report.suites.master.bandDb[0]).toBeGreaterThan(1);
    expect(got.report.suites.master.compDb).toBeGreaterThan(0.5);
  });

  it('Monitor-Graph rechnet dieselben Ketten und meldet deren Latenz', () => {
    const g = new V2MonitorGraph(SR, 128), base = g.mainLatencySamples, x = input();
    const state = monitorSourceDspState({ state: 'PRO', owner: 'a', delegation: null, dspSettings: { suite: DSP_SUITE } });
    g.setSourceDsp(state.active, state.params, state.epoch);
    g.setMasterLimiter(true, master(MASTER_SUITE));
    expect(g.mainLatencySamples).toBe(base + 3);
    const want = reference(), out = new Float32Array(N);
    const chain = [g.dspSuite, g.masterTone, g.masterSuite];
    for (let s = 0; s + 128 <= N; s += 128) {
      let buf: Float32Array[] = [x[0].slice(s, s + 128), x[1].slice(s, s + 128)];
      for (const node of chain) { node.inputs[0].connections[0] = { buffer: buf } as never; node.process({ sampleRate: SR, bufferSize: 128, currentTime: s / SR, quantum: 128 }); buf = node.outputs[0].buffer as Float32Array[]; }
      out.set(buf[0], s);
    }
    let m = 0; for (let i = N / 2; i < N - 128; i++) m = Math.max(m, Math.abs(out[i] - want[0][i]));
    expect(m).toBeLessThan(5e-4); // Blockgröße 128 statt 480 verschiebt nur das Gleiten beim Start
  });

  it('Export: dieselben Ketten aus dem Session-Stand', () => {
    const store: Record<string, unknown> = { dsp: { suite: DSP_SUITE }, master: { suite: MASTER_SUITE, masterMe: { input_gain: 0, tilt_gain: 0, highpass_freq: 10, limiter_threshold: 0, strength: 0 } } };
    const snaps = sessionBounceSnapshots((id) => store[id]);
    const d = new DspPluginAdapter(), m = new MasterPluginAdapter();
    d.restore(snaps.find((s) => s.pluginId === 'dsp')!); m.restore(snaps.find((s) => s.pluginId === 'master')!); m.prepare(SR);
    expect(m.manifest.latencySamples).toBe(m.lookaheadSamples + 3);
    const x = input(), want = reference();
    for (let s = 0; s < N; s += BLOCK) { const channels = x.map((c) => c.subarray(s, s + BLOCK)); const b = { channels, sampleRate: SR, timestamp: s / SR, frameCount: BLOCK }; d.process(b); m.process(b); }
    expect(diff(x[0], want[0], m.lookaheadSamples)).toBeLessThan(1e-6);
  });

  it('ohne Ketten bitgleich zu vorher, inaktives Plugin wirkt nicht', () => {
    const plain = backend({ master: cfg(LIMITER_OFF) });
    const off = backend({ master: cfg(LIMITER_OFF), dsp: cfg({ suite: DSP_SUITE }, false) });
    expect(off.l).toEqual(plain.l);
    expect(backend({ master: cfg(master({ eq: { on: false, gains: Array(15).fill(6) } })) }).l).toEqual(plain.l);
  });
});

describe('Vorrang: masterMONK-EQ an → eqMONK umgangen', () => {
  const eq = cfg({ main: { bands: EQ_BANDS.map((b) => (b.freq === 63 ? 12 : 0)) } });
  const flat15 = { eq: { on: true, gains: Array(15).fill(0) } };
  it('Backend-Main', () => {
    const plain = backend({ master: cfg(LIMITER_OFF) }), withEq = backend({ eq, master: cfg(LIMITER_OFF) });
    expect(diff(withEq.l, plain.l)).toBeGreaterThan(0.1);
    expect(backend({ eq, master: cfg(master(flat15)) }).l).toEqual(plain.l);
    expect(backend({ eq, master: cfg({ ...master(flat15), ...LIMITER_OFF }, false) }).report.stages.eq.outputEnergy).toBeGreaterThan(0);
  });
  it('Monitor: EQ-Knoten umgangen, Rückweg ohne Sprung', () => {
    const g = new V2MonitorGraph(SR, 128);
    g.setMasterEqBands(EQ_BANDS.map((b) => (b.freq === 63 ? 12 : 0)));
    const x = Float32Array.from({ length: SR }, (_, i) => 0.1 * Math.sin((2 * Math.PI * 63 * i) / SR)), y = new Float32Array(SR);
    for (let s = 0, b = 0; s + 128 <= SR; s += 128, b++) {
      if (b === 120) g.setMasterLimiter(true, master(flat15));
      if (b === 240) g.setMasterLimiter(true, master({ eq: { on: false } }));
      const node = g.masterEq; node.inputs[0].connections[0] = { buffer: [x.slice(s, s + 128)] } as never;
      node.process({ sampleRate: SR, bufferSize: 128, currentTime: s / SR, quantum: 128 });
      y.set((node.outputs[0].buffer as Float32Array[])[0], s);
    }
    expect(y.subarray(130 * 128, 239 * 128)).toEqual(x.subarray(130 * 128, 239 * 128));
    let step = 0; for (let i = 1; i < 370 * 128; i++) step = Math.max(step, Math.abs(y[i] - y[i - 1]));
    expect(step).toBeLessThan(0.006);
  });
  it('Export: eqMONK steht auf OFF', () => {
    const store = (on: boolean) => (id: string) => ({ eq: { gains: EQ_BANDS.map(() => 3) }, master: { suite: { eq: { on } } } } as Record<string, unknown>)[id];
    const state = (on: boolean, modes = {}) => sessionBounceSnapshots(store(on), modes).find((s) => s.pluginId === 'eq')?.state;
    expect(state(true)).toBe('OFF'); expect(state(false)).toBe('PRO'); expect(state(true, { master: 'OFF' })).toBe('PRO');
  });
});
