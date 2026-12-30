import { describe, expect, it } from 'vitest';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { BackendMainProcessors, LIMITER_DEFAULTS } from '../server/backendMainProcessors';
import { deskChannelValues } from '../src/core/mixer/deskChannel';
import { V2_CHANNELS, V2StudioGraph } from '../src/core/audio/V2StudioGraph';
import { MONITOR_MASTER_EQ_SPECS, V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { EQ_BANDS } from '../shared/eqBands';
import { MasteringDynamics, masteringLookaheadSamples } from '../src/core/dsp/masteringDynamics';
import { BACKEND_MAIN_LIMITER_DEFAULTS, BACKEND_MAIN_LIMITER_ON } from '../src/core/dsp/backendMainLimiter';
import { panGainLeft, panGainRight } from '../src/core/mixer/panLaw';

// TODO 2.1: Jeder Kanalzug-Wert des Mixer-Halters erreicht Backend-Main und lokalen Monitor gleich.
const channel = (p: Record<string, unknown> = {}) => ({ trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0, pan: 0, fader: 1, mute: false, solo: false, cue: false, xf: 'T', input: 'title', ...p });
const desk = (ch: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
  ({ channels: Array.from({ length: 8 }, (_, i) => channel(i === 1 ? ch : {})), xfd: 0.5, curve: 'smooth', macros: { flt: 0, fx: 0, build: 0 }, ...top });

/** Monitor-Seite: wie `MixerDesk.pushChannel` + `syncV2Mix` die Werte in den V2-Kanalzug schreibt. */
function monitorStrip(d: unknown, i: number) {
  const v = deskChannelValues(d, i);
  const g = new V2StudioGraph();
  const t = V2_CHANNELS[i];
  const db = v.gain <= 0.001 ? -Infinity : 20 * Math.log10(v.gain);
  g.setGainDb(t, db); g.setPan(t, v.pan); g.setFilter(t, v.filter);
  return { gain: g.gains.get(t)!.gain.value, pan: g.pans.get(t)!.pan.value, filter: g.filters.get(t)!.getValue(), send: v.send, cue: v.cue };
}

const ROWS: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ['fader', { fader: 0.5 }, {}],
  ['trim', { trim: -6 }, {}],
  ['filter', { filter: -0.4 }, {}],
  ['pan', { pan: 0.7 }, {}],
  ['send', { send: 0.6 }, {}],
  ['mute', { mute: true }, {}],
  ['solo (anderer Kanal)', {}, { solo: true }],
  ['crossfader-Zuweisung A', { xf: 'A' }, { xfd: 0.8 }],
  ['crossfader B hart', { xf: 'B' }, { xfd: 0.01, curve: 'cut' }],
];

describe('mixerMONK desk → Backend-Main and monitor (table)', () => {
  it.each(ROWS)('%s arrives identically', async (_name, ch, top) => {
    const runtime = createSessionRuntime();
    await runtime.acquirePluginLock('mixer', 'a');
    const solo = top.solo === true;
    const topRest = { ...top }; delete topRest.solo;
    const d = desk(ch, topRest);
    if (solo) (d.channels[0] as Record<string, unknown>).solo = true;
    expect(runtime.session.setPluginSettings('mixer', 'a', { desk: d }).ok).toBe(true);
    const stored = runtime.session.snapshot().pluginSettings.mixer?.settings.desk;
    const backend = (mainProcessorSnapshot(runtime.session, runtime.delegations).mixer!.parameters.sources as Record<string, Record<string, number>>).desk2;
    const mon = monitorStrip(stored, 1);
    expect(backend.gain).toBeCloseTo(mon.gain, 6);
    expect(backend.pan).toBe(mon.pan);
    expect(backend.filter).toBe(mon.filter);
    expect(backend.deskSend).toBe(mon.send);
    // Pan-Gesetz ist an beiden Enden dieselbe Funktion (Monitor `balance`, Backend panLaw).
    expect([panGainLeft(backend.pan), panGainRight(backend.pan)]).toEqual([panGainLeft(mon.pan), panGainRight(mon.pan)]);
  });

  it('non-holder desk writes reach neither end', async () => {
    const runtime = createSessionRuntime();
    await runtime.acquirePluginLock('mixer', 'a');
    runtime.session.setPluginSettings('mixer', 'a', { desk: desk() });
    expect(runtime.session.setPluginSettings('mixer', 'b', { desk: desk({ fader: 0 }) }).ok).toBe(false);
    const backend = (mainProcessorSnapshot(runtime.session, runtime.delegations).mixer!.parameters.sources as Record<string, Record<string, number>>).desk2;
    expect(backend.gain).toBe(1);
  });

  it('cue is monitor-only; channel EQ hi/mid/low reaches Backend-Main and monitor (DJ-Kanal-EQ 2026-12-15)', async () => {
    const runtime = createSessionRuntime();
    await runtime.acquirePluginLock('mixer', 'a');
    runtime.session.setPluginSettings('mixer', 'a', { desk: desk({ cue: true, hi: -26, mid: 3, low: -10 }) });
    const stored = runtime.session.snapshot().pluginSettings.mixer?.settings.desk;
    const backend = (mainProcessorSnapshot(runtime.session, runtime.delegations).mixer!.parameters.sources as Record<string, Record<string, unknown>>).desk2;
    expect(monitorStrip(stored, 1).cue).toBe(true);
    expect(backend).toEqual({ mute: false, gain: 1, pan: 0, filter: 0, deskSend: 0, hi: -26, mid: 3, low: -10 });
    // Monitor: dieselben Werte im V2-Kanalzug (`DeskChannelEq`, gleiche Klasse wie Backend-Main).
    const v = deskChannelValues(stored, 1);
    const g = new V2StudioGraph();
    g.setChannelEq(V2_CHANNELS[1], v.low, v.mid, v.hi);
    expect(g.deskEqs.get(V2_CHANNELS[1])!.eq.getTargets()).toEqual({ low: backend.low, mid: backend.mid, high: backend.hi });
  });
});

// TODO 3.5: identischer Input durch Monitor-Kette (Kanal 1 = drop, 0 dB, Mitte) und Backend-Main.
const SR = 48000;
const N = 128;
const BLOCKS = 200;
const LOUD = (() => {
  const sig = new Float32Array(N * BLOCKS);
  for (let i = 0; i < sig.length; i++) sig[i] = 1.6 * Math.sin((2 * Math.PI * 997 * i) / SR) * (i > sig.length / 2 ? 0.3 : 1);
  return sig;
})();
function renderBoth(sig: Float32Array, params: Record<string, unknown>, masterActive: boolean) {
  const total = sig.length;
  const g = new V2MonitorGraph(SR, N);
  g.setMasterLimiter(masterActive, params);
  const mon = new Float32Array(total);
  const silence = new Float32Array(N);
  const p = new BackendMainProcessors(SR);
  const be = new Float32Array(total);
  for (let b = 0; b < total / N; b++) {
    g.setSourceBuffer('channel1', [sig.slice(b * N, (b + 1) * N)]);
    for (const ch of V2_CHANNELS) if (ch !== 'channel1') g.setSourceBuffer(ch, [silence]);
    const r = g.renderMain({ sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: (b * N) / SR })!;
    mon.set(r[0], b * N);
    const inter = new Float32Array(2 * N);
    for (let i = 0; i < N; i++) inter[2 * i] = inter[2 * i + 1] = sig[b * N + i];
    const out = p.process(new Map([['drop', inter]]), { master: { active: masterActive, parameters: params, epoch: 1 } }, N);
    for (let i = 0; i < N; i++) be[b * N + i] = out[2 * i];
  }
  return { mon, be };
}
const peakOf = (x: Float32Array) => { let m = 0; for (const v of x) m = Math.max(m, Math.abs(v)); return m; };
/** max |mon[i + shift] − be[i]| */
const maxDiff = (mon: Float32Array, be: Float32Array, shift: number) => {
  let m = 0;
  for (let i = 0; i + shift < mon.length; i++) m = Math.max(m, Math.abs(mon[i + shift] - be[i]));
  return m;
};

describe('TODO 3.5: Monitor bildet die Backend-Main-Masterkette nach', () => {
  it('Haupt-EQ: beide Ketten lesen dieselben 10 Bänder aus shared/eqBands', () => {
    expect(EQ_BANDS).toHaveLength(10);
    expect(MONITOR_MASTER_EQ_SPECS.map(b => [b.type, b.freq])).toEqual(EQ_BANDS.map(b => [b.type, b.freq]));
  });

  it('Limiter-Lookahead: beide nutzen MasteringDynamics mit derselben Formel', () => {
    for (const sr of [48000, 96000, 192000]) {
      expect(new MasteringDynamics(sr, 2, { truePeak: true }).lookaheadSamples).toBe(masteringLookaheadSamples(sr));
    }
  });

  it('Limiter-Parameter kommen aus EINER Quelle (Ceiling −1 dBFS, True-Peak an, Schwelle Ceiling − 0,5 dB)', () => {
    expect(LIMITER_DEFAULTS.ceilingDb).toBe(BACKEND_MAIN_LIMITER_DEFAULTS.ceilingDb);
    expect(LIMITER_DEFAULTS.ceilingDb).toBe(-1);
    expect(LIMITER_DEFAULTS.releaseSec).toBe(BACKEND_MAIN_LIMITER_DEFAULTS.releaseSec);
    expect(LIMITER_DEFAULTS.truePeak).toBe(true);
    const g = new V2MonitorGraph(SR, N);
    // Default wie Backend (Betreiber 2026-12-15): Limiter an, −1 dBFS, kein Kompressor.
    expect(g.masterMastering.backendLimiterSettings).toEqual({ ...BACKEND_MAIN_LIMITER_ON });
    g.setMasterLimiter(true, { limiter: { active: true } });
    expect(g.masterMastering.backendLimiterSettings).toEqual({ active: true, ceilingDb: -1, releaseSec: 0.05, truePeak: true, compAttackSec: 0.01, compReleaseSec: 0.05 });
    // Frühere Monitor-Kompressor-Parameter ändern die Kette nicht mehr.
    g.setMasterMastering(-30, 20, 2, 0.3);
    expect(g.masterMastering.backendLimiterSettings?.ceilingDb).toBe(-1);
  });

  it('Reihenfolge wie Backend: Hochpass/Build-up vor dem Haupt-EQ, danach Mastering-Ketten, Gain, Limiter', () => {
    const g = new V2MonitorGraph(SR, N);
    const from = (node: { inputs: Array<{ connections: Array<{ owner?: unknown }> }> }) => node.inputs[0].connections[0];
    expect(from(g.masterEq as never)).toBe(g.masterFx.outputs[0]);
    // TODO 3.5 Lücke 4: Master-Gain sitzt wie im Backend zwischen EQ und Limiter.
    expect(from(g.dspSuite as never)).toBe(g.masterEq.outputs[0]);
    expect(from(g.masterTone as never)).toBe(g.dspSuite.outputs[0]);
    expect(from(g.masterSuite as never)).toBe(g.masterTone.outputs[0]);
    expect(from(g.masterOutputGain as never)).toBe(g.masterSuite.outputs[0]);
    expect(from(g.masterDynamics as never)).toBe(g.masterOutputGain.outputs[0]);
    // A/B „ohne Mastering“ greift vor Input/Low Cut/Tilt und der masterMONK-Kette ab (gleicher Master-Gain).
    expect(from((g as never as { compareGain: never }).compareGain)).toBe(g.dspSuite.outputs[0]);
    expect((g.masterCompare as never as { inputs: Array<{ connections: unknown[] }> }).inputs[1].connections[0]).toBe((g as never as { compareGain: { outputs: unknown[] } }).compareGain.outputs[0]);
    expect(from(g.masterMastering as never)).toBe(g.masterDynamics.outputs[0]);
    expect(from(g.masterDsp as never)).toBe(g.mainBus.outputs[0]);
  });

  it('Parität: identischer Input → Monitor-Kette und Backend-Main bitgleich (Limiter aktiv, −1 dBTP)', () => {
    const params = { limiter: { active: true } };
    const { mon, be } = renderBoth(LOUD, params, true);
    const ceiling = Math.pow(10, -1 / 20);
    expect(peakOf(be)).toBeGreaterThan(ceiling * 0.9);
    expect(peakOf(mon)).toBeLessThanOrEqual(ceiling + 1e-6);
    expect(peakOf(be)).toBeLessThanOrEqual(ceiling + 1e-6);
    expect(maxDiff(mon, be, 0)).toBe(0);
  });

  it('Input, Low Cut, Tilt, Attack und Release des Racks: Monitor = Backend, hörbar gegenüber neutral', () => {
    const rack = { input_gain: 4, highpass_freq: 60, tilt_gain: 3, attack: 25, release: 200 };
    const { mon, be } = renderBoth(LOUD, { rack }, true);
    expect(maxDiff(mon, be, 0)).toBeLessThan(2e-5);
    expect(maxDiff(be, renderBoth(LOUD, {}, true).be, 0)).toBeGreaterThan(0.01);
    expect(peakOf(be)).toBeLessThanOrEqual(Math.pow(10, -1 / 20) + 1e-6);
    // masterMONK aus: gespeicherte Rack-Werte bleiben ohne Wirkung, bitgleich zur Vorgabe.
    expect(maxDiff(renderBoth(LOUD, { rack }, false).be, renderBoth(LOUD, {}, false).be, 0)).toBe(0);
  });

  it('Parität mit eigenem Ceiling (−3 dBFS) und ohne True-Peak', () => {
    const params = { limiter: { active: true, ceilingDb: -3, truePeak: false } };
    const { mon, be } = renderBoth(LOUD, params, true);
    expect(peakOf(mon)).toBeLessThanOrEqual(Math.pow(10, -3 / 20) + 1e-6);
    expect(maxDiff(mon, be, 0)).toBe(0);
  });

  it('Default an: fehlendes `limiter.active` bzw. masterMONK OFF → Limiter aktiv, Monitor = Backend bitgleich', () => {
    const ceiling = Math.pow(10, -1 / 20);
    for (const [active, params] of [[true, {}], [false, { limiter: { active: false } }], [false, {}]] as const) {
      const { mon, be } = renderBoth(LOUD, params, active);
      expect(peakOf(be)).toBeLessThanOrEqual(ceiling + 1e-6);
      expect(peakOf(mon)).toBeLessThanOrEqual(ceiling + 1e-6);
      expect(maxDiff(mon, be, 0)).toBe(0);
    }
  });

  it('Limiter nur bei ausdrücklich gespeichertem `active: false` aus (Monitor nur um den festen Lookahead verzögert)', () => {
    const L = masteringLookaheadSamples(SR);
    for (const [active, params] of [[true, { limiter: { active: false } }]] as const) {
      const { mon, be } = renderBoth(LOUD, params, active);
      expect(peakOf(be)).toBeGreaterThan(1.5);
      expect(peakOf(mon)).toBeGreaterThan(1.5);
      // Kein Eingriff: Monitor = Backend, nur um den PDC-Lookahead versetzt.
      expect(maxDiff(mon, be, L)).toBe(0);
    }
    expect(new V2MonitorGraph(SR, N).mainLatencySamples).toBe(L);
  });
});
