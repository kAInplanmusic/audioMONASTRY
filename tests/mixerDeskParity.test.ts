import { describe, expect, it } from 'vitest';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { LIMITER_DEFAULTS, MASTER_EQ_BANDS } from '../server/backendMainProcessors';
import { deskChannelValues } from '../src/core/mixer/deskChannel';
import { V2_CHANNELS, V2StudioGraph } from '../src/core/audio/V2StudioGraph';
import { MONITOR_MASTER_EQ_SPECS } from '../src/core/audio/V2MonitorGraph';
import { EQ_BANDS } from '../shared/eqBands';
import { MASTERING_DEFAULTS, MasteringDynamics, masteringLookaheadSamples } from '../src/core/dsp/masteringDynamics';
import { panGainLeft, panGainRight } from '../src/core/mixer/panLaw';

// TODO 2.1: Jeder Kanalzug-Wert des Mixer-Halters erreicht Backend-Main und lokalen Monitor gleich.
const channel = (p: Record<string, unknown> = {}) => ({ trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0, pan: 0, fader: 1, mute: false, solo: false, cue: false, xf: 'T', ...p });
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
    const backend = (mainProcessorSnapshot(runtime.session, runtime.delegations).mixer!.parameters.sources as Record<string, Record<string, number>>).song;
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
    const backend = (mainProcessorSnapshot(runtime.session, runtime.delegations).mixer!.parameters.sources as Record<string, Record<string, number>>).song;
    expect(backend.gain).toBe(1);
  });

  it('cue is monitor-only; channel EQ hi/mid/low reaches Backend-Main and monitor (DJ-Kanal-EQ 2026-12-15)', async () => {
    const runtime = createSessionRuntime();
    await runtime.acquirePluginLock('mixer', 'a');
    runtime.session.setPluginSettings('mixer', 'a', { desk: desk({ cue: true, hi: -26, mid: 3, low: -10 }) });
    const stored = runtime.session.snapshot().pluginSettings.mixer?.settings.desk;
    const backend = (mainProcessorSnapshot(runtime.session, runtime.delegations).mixer!.parameters.sources as Record<string, Record<string, unknown>>).song;
    expect(monitorStrip(stored, 1).cue).toBe(true);
    expect(backend).toEqual({ gain: 1, pan: 0, filter: 0, deskSend: 0, hi: -26, mid: 3, low: -10 });
    // Monitor: dieselben Werte im V2-Kanalzug (`DeskChannelEq`, gleiche Klasse wie Backend-Main).
    const v = deskChannelValues(stored, 1);
    const g = new V2StudioGraph();
    g.setChannelEq(V2_CHANNELS[1], v.low, v.mid, v.hi);
    expect(g.deskEqs.get(V2_CHANNELS[1])!.eq.getTargets()).toEqual({ low: backend.low, mid: backend.mid, high: backend.hi });
  });
});

describe('TODO 3.5: Monitor- vs. Backend-Main-Masterkette (was heute identisch ist)', () => {
  it('Haupt-EQ: beide Ketten lesen dieselben 12 Bänder aus shared/eqBands', () => {
    expect(MASTER_EQ_BANDS).toBe(EQ_BANDS);
    expect(MONITOR_MASTER_EQ_SPECS.map(b => [b.type, b.freq])).toEqual(EQ_BANDS.map(b => [b.type, b.freq]));
  });

  it('Limiter-Lookahead: beide nutzen MasteringDynamics mit derselben Formel', () => {
    for (const sr of [48000, 96000, 192000]) {
      expect(new MasteringDynamics(sr, 2, { truePeak: true }).lookaheadSamples).toBe(masteringLookaheadSamples(sr));
    }
  });

  it('Unterschiede bleiben explizit (Betreiberentscheidung, nicht vereinheitlicht)', () => {
    // Ceiling: Monitor 0,98 linear (≈ −0,18 dBFS), Backend −1,0 dBFS.
    expect(MASTERING_DEFAULTS.ceiling).toBe(0.98);
    expect(LIMITER_DEFAULTS.ceilingDb).toBe(-1);
    expect(20 * Math.log10(MASTERING_DEFAULTS.ceiling)).not.toBeCloseTo(LIMITER_DEFAULTS.ceilingDb, 1);
  });
});
