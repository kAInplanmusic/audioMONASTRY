import { describe, expect, it } from 'vitest';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

// TODO 2.1: mixerMONK-Pult (serverseitige Session-Settings, nur Mixer-Halter) speist
// Fader, Pan, DJ-Kanalfilter und Makro 1 des Backend-Main.
const SR = 48000;
const PACKET = SR / 100;
const tone = (hz: number, frames = PACKET) => {
  const x = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) { const v = 0.2 * Math.sin(2 * Math.PI * hz * f / SR); x[2 * f] = v; x[2 * f + 1] = v; }
  return x;
};
const channel = (p: Record<string, unknown> = {}) => ({ trim: 0, filter: 0, pan: 0, fader: 1, mute: false, solo: false, xf: 'T', ...p });
const desk = (channels: Record<number, Record<string, unknown>> = {}, flt = 0) =>
  ({ desk: { channels: Array.from({ length: 8 }, (_, i) => channel(channels[i])), xfd: 0.5, macros: { flt, fx: 0, build: 0 } } });

function setup() {
  const runtime = createSessionRuntime();
  const write = (user: string, settings: unknown) => runtime.session.setPluginSettings('mixer', user, settings);
  /** 0,2 s rendern (10-ms-Pakete), RMS je Quelle getrennt bestimmbar über eigene Prozessorinstanz. */
  const render = (sources: Record<string, number>, processor = withLimiterOff(new BackendMainProcessors(SR))) => {
    const l: number[] = [], r: number[] = [];
    for (let p = 0; p < 20; p++) {
      const out = processor.process(new Map(Object.entries(sources).map(([id, hz]) => [id, tone(hz)])), mainProcessorSnapshot(runtime.session, runtime.delegations));
      if (p >= 10) for (let i = 0; i < out.length; i += 2) { l.push(out[i]); r.push(out[i + 1]); }
    }
    const rms = (x: number[]) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
    return { l: rms(l), r: rms(r) };
  };
  return { runtime, write, render };
}

describe('Backend-Main follows the mixerMONK desk', () => {
  it('fader, pan and DJ filter of the holder change the right channel', async () => {
    const { runtime, write, render } = setup();
    await runtime.acquirePluginLock('mixer', 'a');
    expect(write('a', desk()).ok).toBe(true);
    const ref = render({ song: 1000, drop: 1000 });
    // Kanal 2 = song: Fader 0 → nur drop bleibt.
    write('a', desk({ 1: { fader: 0 } }));
    expect(render({ song: 1000 }).l).toBeLessThan(1e-6);
    expect(render({ drop: 1000 }).l).toBeCloseTo(ref.l / 2, 3);
    // Pan rechts auf Kanal 1 (drop): links stumm.
    write('a', desk({ 0: { pan: 1 } }));
    const panned = render({ drop: 1000 });
    expect(panned.l).toBeLessThan(1e-6);
    expect(panned.r).toBeGreaterThan(0.1);
    // DJ-Filter Tiefpass am linken Anschlag (60 Hz) auf Kanal 2 dämpft 1 kHz stark; drop unberührt.
    write('a', desk({ 1: { filter: -1 } }));
    expect(render({ song: 1000 }).l).toBeLessThan(0.01);
    expect(render({ drop: 1000 }).l).toBeCloseTo(render({ drop: 1000 }).l, 12);
    expect(render({ drop: 1000 }).l).toBeGreaterThan(0.1);
  });

  it('non-holder writes are rejected and have no effect', async () => {
    const { runtime, write, render } = setup();
    await runtime.acquirePluginLock('mixer', 'a');
    write('a', desk());
    const before = render({ song: 1000 });
    expect(write('b', desk({ 1: { fader: 0 } })).ok).toBe(false);
    expect(render({ song: 1000 }).l).toBeCloseTo(before.l, 12);
  });

  it('without desk settings the output is bit-identical to the input sum', async () => {
    const { runtime } = setup();
    await runtime.acquirePluginLock('mixer', 'a');
    const blocks = Array.from({ length: 5 }, () => tone(440));
    const p = withLimiterOff(new BackendMainProcessors(SR));
    const out = blocks.map(x => [...p.process(new Map([['song', x]]), mainProcessorSnapshot(runtime.session, runtime.delegations))]);
    expect(out).toEqual(blocks.map(x => [...x]));
  });

  it('neutral desk (unity fader, centre pan/filter, macro 0) is bit-identical', async () => {
    const { runtime, write } = setup();
    await runtime.acquirePluginLock('mixer', 'a');
    write('a', desk());
    const blocks = Array.from({ length: 5 }, () => tone(440));
    const p = withLimiterOff(new BackendMainProcessors(SR));
    const out = blocks.map(x => [...p.process(new Map([['song', x]]), mainProcessorSnapshot(runtime.session, runtime.delegations))]);
    expect(out).toEqual(blocks.map(x => [...x]));
  });

  it('macro 1 filters the Backend-Main sum (lowpass left, highpass right)', async () => {
    const { runtime, write, render } = setup();
    await runtime.acquirePluginLock('mixer', 'a');
    write('a', desk());
    const flat = render({ song: 5000, drop: 100 });
    write('a', desk({}, -1)); // Tiefpass 200 Hz
    const lp5k = render({ song: 5000 }).l, lp100 = render({ drop: 100 }).l;
    expect(lp5k).toBeLessThan(0.01);
    expect(lp100).toBeGreaterThan(0.1);
    write('a', desk({}, 1)); // Hochpass 2 kHz
    expect(render({ drop: 100 }).l).toBeLessThan(0.01);
    expect(render({ song: 5000 }).l).toBeGreaterThan(0.1);
    expect(flat.l).toBeGreaterThan(0.1);
  });

  it('parameter changes are smoothed (no step at the block boundary)', async () => {
    const { runtime, write } = setup();
    await runtime.acquirePluginLock('mixer', 'a');
    write('a', desk());
    const p = withLimiterOff(new BackendMainProcessors(SR));
    const dc = () => { const x = new Float32Array(PACKET * 2).fill(0.5); return x; };
    const snap = () => mainProcessorSnapshot(runtime.session, runtime.delegations);
    const a = p.process(new Map([['song', dc()]]), snap()).slice();
    write('a', desk({ 1: { fader: 0 } }));
    const b = p.process(new Map([['song', dc()]]), snap());
    expect(Math.abs(b[0] - a[a.length - 2])).toBeLessThan(0.01);
    expect(b[b.length - 2]).toBeLessThan(1e-6);
  });
});
