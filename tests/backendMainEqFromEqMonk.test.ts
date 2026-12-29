import { describe, expect, it } from 'vitest';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

// TODO 2.4 C2 Rest: eqMONK-Session-Settings (serverseitig, nur Halter/gültige R5-Delegation)
// speisen den Haupt-EQ im Backend-Main. Schreibpfad wie `plugin-settings` in server/realtime.ts.
const SR = 48000;
const PACKET = SR / 100;
const tone = (hz: number, frames = PACKET) => {
  const x = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) { const v = 0.2 * Math.sin(2 * Math.PI * hz * f / SR); x[2 * f] = v; x[2 * f + 1] = v; }
  return x;
};
const rms = (x: Float32Array, from = 0) => { let s = 0; for (let i = from; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length - from)); };
const boost = (db: number) => { const g = Array(10).fill(0); g[2] = db; return { gains: g, qs: Array(10).fill(1), power: true }; };

function setup() {
  const runtime = createSessionRuntime();
  const write = (user: string, settings: unknown, generation?: string) => runtime.session.setPluginSettings('eq', user, settings, Date.now(),
    () => runtime.delegations.valid({ pluginId: 'eq', generationId: generation as string }, user, 'eq'));
  /** Rendert 0,2 s 100-Hz-Ton in 10-ms-Paketen und liefert den RMS der zweiten Hälfte. */
  const render = (processor = withLimiterOff(new BackendMainProcessors(SR))) => {
    const out: number[] = [];
    for (let p = 0; p < 20; p++) out.push(...processor.process(new Map([['song', tone(100)]]), mainProcessorSnapshot(runtime.session, runtime.delegations)));
    return rms(Float32Array.from(out), out.length / 2);
  };
  const mode = (state: string, actor = 'a') => runtime.session.applyEvent({ id: crypto.randomUUID(), type: 'plugin-state', senderUserId: actor, pluginId: 'eq', state });
  return { runtime, write, render, mode };
}

describe('Backend-Main EQ is fed by eqMONK session settings', () => {
  it('holder settings change the backend EQ response; a non-holder write is rejected without effect', async () => {
    const { runtime, write, render, mode } = setup();
    await runtime.acquirePluginLock('eq', 'a'); mode('PRO');
    const flat = render();
    expect(write('a', boost(12)).ok).toBe(true);
    const boosted = render();
    expect(boosted / flat).toBeGreaterThan(2);
    expect(write('viewer', boost(-24)).ok).toBe(false);
    expect(runtime.session.getPluginSettings('eq')?.settings.gains).toEqual(boost(12).gains);
    expect(render()).toBeCloseTo(boosted, 9);
  });

  it('eqMONK OFF (and Power aus) is a bit-identical bypass', async () => {
    const { runtime, write, mode } = setup();
    await runtime.acquirePluginLock('eq', 'a'); mode('PRO');
    write('a', boost(12));
    const dry = Array.from({ length: 5 }, () => tone(100));
    const run = () => { const p = withLimiterOff(new BackendMainProcessors(SR)); return dry.map(x => [...p.process(new Map([['song', x]]), mainProcessorSnapshot(runtime.session, runtime.delegations))]); };
    const expected = dry.map(x => [...x]);
    mode('OFF');
    expect(run()).toEqual(expected);
    mode('PRO'); write('a', { ...boost(12), power: false });
    expect(run()).toEqual(expected);
  });

  it('accepts a delegated write while the generation is valid and rejects it after revoke', async () => {
    const { runtime, write, render } = setup();
    await runtime.acquirePluginLock('eq', 'a');
    const grant = runtime.delegations.start('eq', 'a');
    const flat = render();
    expect(write('a', boost(12), grant.generationId).ok).toBe(true);
    const boosted = render();
    expect(boosted / flat).toBeGreaterThan(2);
    runtime.delegations.revoke('eq');
    expect(write('a', boost(-12), grant.generationId).ok).toBe(false);
    expect(runtime.session.getPluginSettings('eq')?.settings.gains).toEqual(boost(12).gains);
    // Widerruf: keine Autorität mehr → Bypass.
    expect(render()).toBeCloseTo(flat, 9);
  });

  it('masterMONK backendMain fields no longer drive the main EQ', async () => {
    const { runtime, render } = setup();
    await runtime.acquirePluginLock('mixer', 'a'); await runtime.acquirePluginLock('master', 'a');
    runtime.session.applyEvent({ id: crypto.randomUUID(), type: 'plugin-state', senderUserId: 'a', pluginId: 'master', state: 'PRO' });
    const before = render();
    runtime.session.setPluginSettings('master', 'a', { backendMain: { gain: 1, bands: Array(10).fill(12) } });
    expect(render()).toBeCloseTo(before, 9);
  });
});
