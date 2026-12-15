/**
 * TODO 2.4 C4 Rest / B: matched-Entwurf (eqMONK `design: 'matched'`) ist in
 * Monitor (`master-eq-bands` → V2SinkEngine → V2MonitorGraph), Backend-Main,
 * Bounce-Adapter (`EqPluginAdapter`, Parameter `design`) und Terminal-Kurve
 * identisch zu `shared/eqMath.ts` (≤ 0,1 dB bei 48 kHz). Standard RBJ bleibt
 * bitgleich. Instabile Koeffizientensätze werden verworfen (`isStableBiquad`).
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS, EQ_MAX_CASCADE } from '../shared/eqBands';
import { chainMagnitude, writeBandStagesStable } from '../shared/eqMath';
import { V2SinkEngine } from '../src/core/audio/live/V2SinkEngine';
import { AudioPort } from '../src/core/audio/AudioGraph';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { EqPluginAdapter, EQ_DESIGN_PARAM, EQ_GAIN_PARAMS } from '../src/plugins/adapters/EqPluginAdapter';
import { eqBounceSnapshot } from '../src/plugins/bounceSettings';
import { eqTerminalCurveDb, sanitizeEqDesign } from '../src/components/eqTerminalCurve';
import { eqSessionSettings } from '../src/components/eqCompare';
import type { PluginState } from '../src/plugins/types';

const SR = 48000;
const BLOCK = 128;
const TOL_DB = 0.1;
const AMP = 0.02;
const GAINS = EQ_BANDS.map((_d, i) => (i === 10 ? 9 : i === 11 ? -8 : i === 6 ? 4 : 0));
const PROBES = [2500, 9000, 14000, 17000];

function sine(freq: number, frames: number): Float32Array {
  return Float32Array.from({ length: frames }, (_, i) => AMP * Math.sin((2 * Math.PI * freq * i) / SR));
}
function tailDb(x: ArrayLike<number>, y: ArrayLike<number>, stride = 1): number {
  let ex = 0; let ey = 0;
  for (let i = x.length / 2; i < x.length; i++) { ex += x[i] * x[i]; ey += y[i * stride] * y[i * stride]; }
  return 10 * Math.log10(ey / ex);
}
function expectedDb(freq: number, matched: boolean): number {
  return 20 * Math.log10(chainMagnitude(EQ_BANDS.map((d, i) => ({ type: d.type, freq: d.freq, q: d.q, gainDb: GAINS[i], matched })), freq, SR));
}

function monitorDb(freq: number, design?: string): number {
  const engine = new V2SinkEngine(SR, BLOCK);
  // derselbe Aufruf wie die Worklet-Nachricht `master-eq-bands` (v2SinkProcessor)
  expect(engine.setMasterEqBands(GAINS, 0, undefined, undefined, undefined, design)).toBe(true);
  const node = engine.studio.masterEq;
  const x = sine(freq, SR);
  const y = new Float32Array(SR);
  const port = new AudioPort(node, 'output', 'parity-input');
  node.inputs[0].connections[0] = port;
  for (let s = 0; s < SR; s += BLOCK) {
    const inL = x.slice(s, s + BLOCK);
    port.buffer = [inL, inL.slice()];
    node.process({ sampleRate: SR, bufferSize: BLOCK, currentTime: s / SR, quantum: BLOCK });
    y.set((node.outputs[0].buffer as Float32Array[])[0], s);
  }
  return tailDb(x, y);
}

function backendDb(freq: number, design?: string): number {
  const proc = new BackendMainProcessors(SR);
  const x = sine(freq, SR);
  const inter = new Float32Array(SR * 2);
  for (let i = 0; i < SR; i++) { inter[2 * i] = x[i]; inter[2 * i + 1] = x[i]; }
  const out = new Float32Array(SR * 2);
  const snapshot = { eq: { active: true, parameters: { main: { bands: GAINS, preampDb: 0, design } }, epoch: 1 } };
  const packet = SR / 100;
  for (let s = 0; s < SR; s += packet) out.set(proc.process(new Map([['song', inter.slice(2 * s, 2 * (s + packet))]]), snapshot), 2 * s);
  return tailDb(x, out, 2);
}

function bounceOut(freq: number, raw: Record<string, unknown>): { x: Float32Array; y: Float32Array } {
  const snap = eqBounceSnapshot({ gains: GAINS, power: true, ...raw });
  const adapter = new EqPluginAdapter();
  adapter.restore(snap ?? { pluginId: 'eq', state: 'PRO' as PluginState, parameters: {} });
  const x = sine(freq, SR);
  const y = x.slice();
  adapter.process({ channels: [y], sampleRate: SR, timestamp: 0, frameCount: SR });
  return { x, y };
}

describe('C4 Rest: matched gleich in Monitor, Backend-Main, Bounce und Kurve', () => {
  for (const f of PROBES) {
    it(`matched bei ${f} Hz`, () => {
      const exp = expectedDb(f, true);
      const settings = eqSessionSettings({ gains: GAINS, qs: EQ_BANDS.map((b) => b.q), power: true, preampDb: 0, ab: { slot: 'A', other: null }, design: 'matched' });
      expect(settings.design).toBe('matched');
      expect(Math.abs(monitorDb(f, 'matched') - exp)).toBeLessThanOrEqual(TOL_DB);
      expect(Math.abs(backendDb(f, 'matched') - exp)).toBeLessThanOrEqual(TOL_DB);
      const { x, y } = bounceOut(f, { design: settings.design });
      expect(Math.abs(tailDb(x, y) - exp)).toBeLessThanOrEqual(TOL_DB);
      const curve = eqTerminalCurveDb(GAINS, EQ_BANDS.map((b) => b.q), 0, [f], SR, { design: 'matched' })[0];
      expect(Math.abs(curve - exp)).toBeLessThanOrEqual(1e-9);
    });
  }

  it('matched unterscheidet sich nahe Nyquist messbar von RBJ (wirklich angeschlossen)', () => {
    expect(Math.abs(expectedDb(17000, true) - expectedDb(17000, false))).toBeGreaterThan(0.5);
    expect(Math.abs(monitorDb(17000, 'matched') - monitorDb(17000, 'rbj'))).toBeGreaterThan(0.5);
  });

  it('Standard matched (Betreiber 2026-12-15): fehlend = matched, gespeichertes rbj bleibt rbj', () => {
    const qs = EQ_BANDS.map((d) => d.q);
    // Bounce: fehlend = matched bitgleich, rbj ausdruecklich anders
    const a = bounceOut(17000, {});
    const m = bounceOut(17000, { design: 'matched' });
    const r = bounceOut(17000, { design: 'rbj' });
    expect(Array.from(a.y)).toEqual(Array.from(m.y));
    expect(Array.from(r.y)).not.toEqual(Array.from(a.y));
    expect(eqBounceSnapshot({ gains: GAINS })?.parameters[EQ_DESIGN_PARAM]).toBe('matched');
    expect(eqBounceSnapshot({ gains: GAINS, design: 'rbj' })?.parameters[EQ_DESIGN_PARAM]).toBe('rbj');
    // Monitor/Backend: fehlend = matched
    expect(monitorDb(17000, undefined)).toBe(monitorDb(17000, 'matched'));
    expect(backendDb(17000, undefined)).toBe(backendDb(17000, 'matched'));
    // Kurve: fehlend = matched
    expect(eqTerminalCurveDb(GAINS, qs, 0, PROBES, SR)).toEqual(eqTerminalCurveDb(GAINS, qs, 0, PROBES, SR, { design: 'matched' }));
    // Session: Entwurf wird immer gespeichert; alte Sessions ohne Feld bekommen matched
    const base = { gains: GAINS, qs, power: true, preampDb: 0, ab: { slot: 'A' as const, other: null } };
    expect(eqSessionSettings({ ...base, design: 'rbj' }).design).toBe('rbj');
    expect(eqSessionSettings({ ...base, design: 'matched' }).design).toBe('matched');
    expect(eqSessionSettings(base).design).toBe('matched');
    expect(sanitizeEqDesign(undefined)).toBe('matched');
    expect(sanitizeEqDesign('rbj')).toBe('rbj');
  });
});

describe('B: instabile Koeffizientensätze verwerfen (isStableBiquad)', () => {
  const mk = () => Array.from({ length: EQ_MAX_CASCADE }, () => Float64Array.of(1, 0, 0, 0, 0));

  it('stabiler Satz wird übernommen', () => {
    const outs = mk();
    const n = writeBandStagesStable('peaking', 1000, 6, 1, 12, SR, outs, mk());
    expect(n).toBe(1);
    expect(outs[0][0]).not.toBe(1);
  });

  it('instabiler/nicht-finiter Satz wird verworfen, letzter stabiler Satz bleibt', () => {
    const outs = mk();
    expect(writeBandStagesStable('peaking', 1000, 6, 1, 12, SR, outs, mk())).toBe(1);
    const keep = Array.from(outs[0]);
    expect(writeBandStagesStable('peaking', Number.NaN, 6, 1, 12, SR, outs, mk())).toBe(-1);
    expect(Array.from(outs[0])).toEqual(keep);
  });

  it('Adapter zählt keine Verwerfungen bei Extremwerten innerhalb der Klemmen', () => {
    const adapter = new EqPluginAdapter();
    const params: Record<string, number | string> = { [EQ_DESIGN_PARAM]: 'matched' };
    EQ_GAIN_PARAMS.forEach((p, i) => { params[p] = i % 2 ? 24 : -24; });
    adapter.restore({ pluginId: 'eq', state: 'PRO' as PluginState, parameters: params });
    const y = sine(1000, 4096);
    adapter.process({ channels: [y], sampleRate: SR, timestamp: 0, frameCount: 4096 });
    expect(adapter.unstableRejected).toBe(0);
    expect(y.every(Number.isFinite)).toBe(true);
  });
});
