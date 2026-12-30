import { describe, expect, it } from 'vitest';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot, mixerDeskParameters } from '../server/backendMainProcessorControl';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

// TODO 2.1: Kanal-Send, Makro 2 (FX-Return), Makro 3 (Build-up) und FX LOCK am Backend-Main.
const SR = 48000;
const PACKET = SR / 100;
const tone = (hz: number) => {
  const x = new Float32Array(PACKET * 2);
  for (let f = 0; f < PACKET; f++) { const v = 0.2 * Math.sin(2 * Math.PI * hz * f / SR); x[2 * f] = v; x[2 * f + 1] = v; }
  return x;
};
const channel = (p: Record<string, unknown> = {}) => ({ trim: 0, filter: 0, pan: 0, fader: 1, mute: false, solo: false, xf: 'T', send: 0, input: 'title', ...p });
const desk = (o: { send?: number; fx?: number; build?: number; fxLock?: boolean } = {}) => ({ desk: {
  channels: Array.from({ length: 8 }, (_, i) => channel(i === 1 ? { send: o.send ?? 0 } : {})),
  xfd: 0.5, fxLock: o.fxLock ?? false, macros: { flt: 0, fx: o.fx ?? 0, build: o.build ?? 0 },
} });

async function setup(withEffect = true) {
  const runtime = createSessionRuntime();
  await runtime.acquirePluginLock('mixer', 'a');
  if (withEffect) {
    await runtime.acquirePluginLock('effect', 'a');
    runtime.session.applyEvent({ id: crypto.randomUUID(), type: 'plugin-state', senderUserId: 'a', pluginId: 'effect', state: 'PRO' });
    runtime.session.setPluginSettings('effect', 'a', { backendMain: { wet: 1, feedback: 0, rate: 0.5, depth: 0.5, bits: 4, sampleReduction: 8 } });
  }
  const write = (user: string, settings: unknown) => runtime.session.setPluginSettings('mixer', user, settings);
  const processor = withLimiterOff(new BackendMainProcessors(SR));
  /** Differenz-Energie zum trockenen Eingang (Kanal 2, 1 kHz) über 10 Pakete nach 10 Einschwingpaketen. */
  const diff = () => {
    let e = 0;
    for (let p = 0; p < 20; p++) {
      const x = tone(1000);
      const out = processor.process(new Map([['desk2', x]]), mainProcessorSnapshot(runtime.session, runtime.delegations));
      if (p >= 10) for (let i = 0; i < out.length; i++) e += (out[i] - x[i]) ** 2;
    }
    return e;
  };
  return { runtime, write, processor, diff };
}

describe('Backend-Main: send, macro 2/3 and FX LOCK of the mixerMONK desk', () => {
  it('maps channel send to the per-source effect send', () => {
    const d = mixerDeskParameters(desk({ send: 0.4 }).desk);
    expect(d?.sources.desk2.deskSend).toBe(0.4);
    expect(d?.sources.desk1.deskSend).toBe(0);
    expect(d?.sources.desk2.sendEffect).toBeUndefined();
  });

  it('channel send routes the source into the effect bus', async () => {
    const { write, processor, diff } = await setup();
    write('a', desk({ send: 1, fx: 1 }));
    diff();
    expect(processor.lastReport.stages.effect.inputEnergy).toBeGreaterThan(0);
    write('a', desk({ send: 0, fx: 1 }));
    diff();
    expect(processor.lastReport.stages.effect.inputEnergy).toBe(0);
  });

  it('macro 2 = 0 keeps the effectMONK return audible (non-desk send)', async () => {
    const { write, diff } = await setup();
    write('a', { ...desk({ fx: 0 }), backendMain: { sources: { desk2: { sendEffect: 1 } } } });
    expect(diff()).toBeGreaterThan(0);
  });

  it('macro 2 scales only the desk sends', async () => {
    const { write, diff } = await setup();
    write('a', desk({ send: 1, fx: 0 }));
    expect(diff()).toBe(0);
    write('a', desk({ send: 1, fx: 0.5 }));
    const half = diff();
    write('a', desk({ send: 1, fx: 1 }));
    const full = diff();
    expect(half).toBeGreaterThan(0);
    // Effekt moduliert zeitabhängig: nur monoton prüfen (Return-Pegel 0,5 → 1).
    expect(full).toBeGreaterThan(half * 2);
  });

  it('macro 3 enables the build-up chain above 0.5 only', async () => {
    const { write, diff } = await setup(false);
    write('a', desk({ build: 0.5 }));
    expect(diff()).toBe(0);
    write('a', desk({ build: 0.6 }));
    expect(diff()).toBeGreaterThan(1e-3);
  });

  it('FX LOCK freezes macros 2/3 and catches up after unlocking', async () => {
    const { write, diff } = await setup();
    write('a', desk({ send: 1, fx: 0 }));
    expect(diff()).toBe(0);
    write('a', desk({ send: 1, fx: 1, build: 1, fxLock: true }));
    expect(diff()).toBe(0);
    write('a', desk({ send: 1, fx: 1, build: 0, fxLock: false }));
    expect(diff()).toBeGreaterThan(0);
  });

  it('non-holder writes have no effect', async () => {
    const { write, diff } = await setup();
    write('a', desk({ send: 1, fx: 0 }));
    expect(write('b', desk({ send: 1, fx: 1, build: 1 })).ok).toBe(false);
    expect(diff()).toBe(0);
  });

  it('defaults stay bit-identical (neutral desk, active effect without send)', async () => {
    const { write, diff } = await setup();
    write('a', desk());
    expect(diff()).toBe(0);
  });

  it('smooths the build-up onset (no step at the block boundary)', async () => {
    const { runtime, write, processor } = await setup(false);
    write('a', desk());
    const snap = () => mainProcessorSnapshot(runtime.session, runtime.delegations);
    const dc = () => new Float32Array(PACKET * 2).fill(0.5);
    const a = processor.process(new Map([['desk2', dc()]]), snap()).slice();
    write('a', desk({ build: 1 }));
    const b = processor.process(new Map([['desk2', dc()]]), snap());
    expect(Math.abs(b[0] - a[a.length - 2])).toBeLessThan(0.05);
  });
});
