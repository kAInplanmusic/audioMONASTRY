/**
 * TODO 2.4 B3/B4: Vorpegel-Empfehlung und Anzeige = Engine.
 * - B3: `eqTerminalPreampSuggestion` (auf `recommendPreamp`) und Vorpegel-Pfad
 *   (Adapter, `ParametricEqNode`, V2MonitorGraph).
 * - B4: die vom eqMONK-Terminal gezeichnete Kurve (`eqTerminalCurveDb`) gegen
 *   den gemessenen Betragsfrequenzgang des `EqPluginAdapter` (Sinus je Punkt,
 *   eingeschwungen). Toleranz ≤ 0,1 dB (docs/DSP_PARITY_TOLERANCES.md, Abschnitt 1).
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS } from '../shared/eqBands';
import { EqPluginAdapter, EQ_GAIN_PARAMS, EQ_PREAMP_PARAM, EQ_Q_PARAMS } from '../src/plugins/adapters/EqPluginAdapter';
import { eqBounceSnapshot } from '../src/plugins/bounceSettings';
import { eqTerminalCurveDb, eqTerminalPreampSuggestion, EQ_PREAMP_RESERVE_DB } from '../src/components/eqTerminalCurve';
import { ParametricEqNode } from '../src/core/audio/nodes/processingNodes';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import type { PluginState } from '../src/plugins/types';

const SR = 48000;
const TOL_DB = 0.1;
const QS = EQ_BANDS.map((b) => b.q);
const flat = () => EQ_BANDS.map(() => 0);

describe('B3 Vorpegel-Empfehlung', () => {
  it('keine Anhebung -> 0 dB', () => {
    expect(eqTerminalPreampSuggestion(flat(), QS).preampDb).toBe(0);
    expect(eqTerminalPreampSuggestion(EQ_BANDS.map(() => -6), QS).preampDb).toBe(0);
  });

  it('+6 dB in einem Band -> ≤ −6 dB (mit Reserve)', () => {
    const gains = flat();
    gains[5] = 6;
    const r = eqTerminalPreampSuggestion(gains, QS);
    expect(r.maxGainDb).toBeGreaterThanOrEqual(6 - 1e-6);
    expect(r.preampDb).toBeLessThanOrEqual(-6);
    expect(r.preampDb).toBeLessThanOrEqual(-(r.maxGainDb + EQ_PREAMP_RESERVE_DB) + 1e-9);
    expect(r.preampDb).toBeGreaterThan(-(r.maxGainDb + EQ_PREAMP_RESERVE_DB) - 0.1 - 1e-9);
  });

  it('überlappende Anhebungen summieren sich (Kette, nicht Einzelband)', () => {
    const gains = flat();
    gains[5] = 6;
    gains[6] = 6;
    const r = eqTerminalPreampSuggestion(gains, QS);
    const curveMax = Math.max(...eqTerminalCurveDb(gains, QS, 0, Array.from({ length: 4096 }, (_, i) => 20 * Math.pow(1000, i / 4095))));
    expect(r.maxGainDb).toBeGreaterThan(6.5);
    expect(r.maxGainDb).toBeGreaterThanOrEqual(curveMax - 0.01); // Rasterauflösung; Reserve 0,5 dB deckt das ab
    expect(r.preampDb).toBeLessThanOrEqual(-curveMax);
  });

  it('übernommener Vorschlag: Kurvenmaximum ≤ 0 dB', () => {
    const gains = [4, 3, 2, 1, 1, 1, 2, 3, 3, 2, 1, 1];
    const { preampDb } = eqTerminalPreampSuggestion(gains, QS);
    const grid = Array.from({ length: 2048 }, (_, i) => 20 * Math.pow(1000, i / 2047));
    expect(Math.max(...eqTerminalCurveDb(gains, QS, preampDb, grid))).toBeLessThanOrEqual(0);
  });
});

function adapterWith(gains: number[], preampDb: number): EqPluginAdapter {
  const adapter = new EqPluginAdapter();
  const parameters: Record<string, number | boolean> = { power: true, [EQ_PREAMP_PARAM]: preampDb };
  gains.forEach((g, i) => { parameters[EQ_GAIN_PARAMS[i]] = g; parameters[EQ_Q_PARAMS[i]] = QS[i]; });
  adapter.restore({ pluginId: 'eq', state: 'PRO' as PluginState, parameters });
  return adapter;
}

function measureDb(gains: number[], preampDb: number, freq: number): number {
  const adapter = adapterWith(gains, preampDb);
  const frames = SR;
  const x = Float32Array.from({ length: frames }, (_, i) => 0.1 * Math.sin((2 * Math.PI * freq * i) / SR));
  const y = x.slice();
  adapter.process({ channels: [y], sampleRate: SR, timestamp: 0, frameCount: frames });
  let ex = 0;
  let ey = 0;
  for (let i = frames / 2; i < frames; i++) { ex += x[i] * x[i]; ey += y[i] * y[i]; }
  return 10 * Math.log10(ey / ex);
}

describe('B4 angezeigte Kurve = gemessener Frequenzgang des EqPluginAdapter', () => {
  const gains = [5, 0, -4, 3, 0, 6, -3, 0, 4, 0, -5, 2];
  const preampDb = -3;
  const probes = [40, 100, 250, 600, 1000, 2500, 5000, 9000, 14000, 18000];
  const drawn = eqTerminalCurveDb(gains, QS, preampDb, probes, SR);
  probes.forEach((f, k) => {
    it(`${f} Hz`, () => {
      expect(Math.abs(measureDb(gains, preampDb, f) - drawn[k])).toBeLessThanOrEqual(TOL_DB);
    });
  });
});

describe('Vorpegel im Engine-/Bounce-Pfad', () => {
  const block = () => Float32Array.from({ length: 512 }, (_, i) => 0.3 * Math.sin(i * 0.05));

  it('Adapter: flach + Vorpegel 0 = bit-identisch; nur Vorpegel = reine Skalierung', () => {
    const a = block();
    const b = a.slice();
    adapterWith(flat(), 0).process({ channels: [b], sampleRate: SR, timestamp: 0, frameCount: b.length });
    expect(Array.from(b)).toEqual(Array.from(a));
    const c = a.slice();
    adapterWith(flat(), -6).process({ channels: [c], sampleRate: SR, timestamp: 0, frameCount: c.length });
    const g = Math.pow(10, -6 / 20);
    for (let i = 0; i < a.length; i++) expect(c[i]).toBeCloseTo(a[i] * g, 6);
  });

  it('Bounce-Snapshot trägt den Session-Vorpegel (geklemmt)', () => {
    expect(eqBounceSnapshot({ gains: flat(), preampDb: -4.5 })!.parameters).toMatchObject({ preamp: -4.5 });
    expect(eqBounceSnapshot({ gains: flat(), preampDb: 3 })!.parameters).toMatchObject({ preamp: 0 });
    expect(eqBounceSnapshot({ gains: flat() })!.parameters).toMatchObject({ preamp: 0 });
  });

  it('ParametricEqNode: Vorpegel wirkt, ohne Vorpegel bleibt flach bit-identisch', () => {
    const node = new ParametricEqNode('t', EQ_BANDS.map((b, i) => ({ id: `b${i}`, type: b.type, freq: b.freq, q: b.q })));
    const ctx = { sampleRate: SR, bufferSize: 128, currentTime: 0 } as never;
    const input = [Float32Array.from({ length: 128 }, (_, i) => 0.2 * Math.sin(i * 0.1))];
    const run = () => {
      (node as unknown as { inputBuffer: () => Float32Array[] }).inputBuffer = () => input;
      node.process(ctx);
      return Array.from(node.outputs[0].buffer![0]);
    };
    expect(run()).toEqual(Array.from(input[0]));
    node.setPreampDb(-6);
    run(); // Rampe über einen Block
    const out = run();
    const g = Math.pow(10, -6 / 20);
    out.forEach((v, i) => expect(v).toBeCloseTo(input[0][i] * g, 6));
    node.setPreampDb(0);
    run();
    expect(run()).toEqual(Array.from(input[0]));
  });

  it('V2MonitorGraph: master-eq-bands mit Vorpegel, ungültig/fehlend = 0 dB', () => {
    const graph = new V2MonitorGraph(SR, 128);
    expect(graph.setMasterEqBands(flat(), -5)).toBe(true);
    expect(graph.getMasterEqPreampDb()).toBe(-5);
    expect(graph.setMasterEqBands(flat(), 7)).toBe(true);
    expect(graph.getMasterEqPreampDb()).toBe(0);
    expect(graph.setMasterEqBands(flat())).toBe(true);
    expect(graph.getMasterEqPreampDb()).toBe(0);
  });
});
