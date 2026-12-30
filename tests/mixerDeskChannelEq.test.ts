/**
 * TODO 2.1 · DJ-Kanal-EQ Hi/Mid/Low (Betreiber 2026-12-15, AGENTS.md #7) und
 * sechs Pad-Regler je Deck = Kanalzug. Eine Rechnung (`src/core/mixer/deskChannel.ts`)
 * für V2-Monitor und Backend-Main.
 */
import { describe, expect, it } from 'vitest';
import {
  DESK_EQ_HIGH_HZ, DESK_EQ_LOW_HZ, DESK_EQ_MAX_DB, DESK_EQ_MID_HZ, DESK_EQ_MIN_DB, DESK_PAD_KNOBS,
  DeskChannelEq, deskChannelValues, deskEqDb, deskEqResponseDb, deskPadPatch, writeDeskEqBand,
} from '../src/core/mixer/deskChannel';
import { isStableBiquad } from '../shared/eqMath';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import type { IProcessingContext } from '../src/core/audio/types';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

const flat = { low: 0, mid: 0, high: 0 };

/** Pegel eines Sinus nach dem EQ (eingeschwungen), in dB. */
function measureDb(eq: DeskChannelEq, freq: number, sr: number): number {
  const n = Math.round(sr * 0.5);
  const buf = new Float64Array(n);
  for (let i = 0; i < n; i++) buf[i] = Math.sin((2 * Math.PI * freq * i) / sr);
  eq.process([buf], 1, n);
  let peak = 0;
  for (let i = Math.floor(n / 2); i < n; i++) peak = Math.max(peak, Math.abs(buf[i]));
  return 20 * Math.log10(peak);
}

describe('DJ-Kanal-EQ · gemeinsame Rechnung', () => {
  it.each([48000, 96000])('Frequenzgang je Band bei %i Hz (Messung = Formel)', (sr) => {
    for (const [band, hz, gains] of [
      ['low', DESK_EQ_LOW_HZ / 2, { ...flat, low: -12 }],
      ['mid', DESK_EQ_MID_HZ, { ...flat, mid: 6 }],
      ['high', DESK_EQ_HIGH_HZ * 1.3, { ...flat, high: -12 }],
    ] as const) {
      const eq = new DeskChannelEq(sr);
      eq.setGains(gains.low, gains.mid, gains.high);
      eq.reset(); // eingeschwungen ab Start
      const measured = measureDb(eq, hz, sr);
      expect(measured, band).toBeCloseTo(deskEqResponseDb(gains, hz, sr), 1);
    }
    // Mid +6 dB in der Bandmitte; Low/High wirken jeweils nicht im anderen Bereich.
    expect(deskEqResponseDb({ ...flat, mid: 6 }, DESK_EQ_MID_HZ, sr)).toBeCloseTo(6, 3);
    expect(Math.abs(deskEqResponseDb({ ...flat, low: -26 }, 8000, sr))).toBeLessThan(0.1);
    expect(Math.abs(deskEqResponseDb({ ...flat, high: -26 }, 100, sr))).toBeLessThan(0.1);
  });

  it('Kill bei −26 dB: Band liegt ≈ −26 dB, Bereich geklemmt', () => {
    const sr = 48000;
    expect(deskEqResponseDb({ ...flat, low: -26 }, 20, sr)).toBeLessThan(-24);
    expect(deskEqResponseDb({ ...flat, mid: -26 }, DESK_EQ_MID_HZ, sr)).toBeCloseTo(-26, 3);
    expect(deskEqResponseDb({ ...flat, high: -26 }, 20000, sr)).toBeLessThan(-23);
    expect(deskEqDb(-99)).toBe(DESK_EQ_MIN_DB);
    expect(deskEqDb(99)).toBe(DESK_EQ_MAX_DB);
    expect(deskEqDb(Number.NaN)).toBe(0);
  });

  it('Koeffizienten im ganzen Bereich stabil (44,1–192 kHz)', () => {
    const c = [0, 0, 0, 0, 0];
    for (const sr of [44100, 48000, 96000, 192000]) for (const band of ['low', 'mid', 'high'] as const) {
      for (let g = DESK_EQ_MIN_DB; g <= DESK_EQ_MAX_DB; g += 0.5) {
        writeDeskEqBand(band, g, sr, c);
        expect(isStableBiquad(c)).toBe(true);
      }
    }
  });

  it('Neutralstellung ist bitgleicher Bypass', () => {
    const eq = new DeskChannelEq(48000);
    const x = Float32Array.from({ length: 256 }, (_, i) => Math.sin(i * 0.37) * 0.7);
    const y = x.slice();
    eq.setGains(0, 0, 0);
    eq.process([y], 1, y.length);
    expect(y).toEqual(x);
    expect(eq.isBypassed()).toBe(true);
  });

  it('Änderung wird geglättet (kein Sprung), Rückkehr auf 0 dB endet im Bypass', () => {
    const sr = 48000, n = 128;
    const eq = new DeskChannelEq(sr);
    const dc = new Float64Array(n);
    eq.setGains(0, 0, 0);
    // Gleichanteil: Low-Shelf −26 dB wirkt voll; geglättet fällt der Pegel stetig.
    eq.setGains(-26, 0, 0);
    let prev = 1, maxStep = 0;
    for (let b = 0; b < 40; b++) {
      dc.fill(1);
      eq.process([dc], 1, n);
      for (let i = 0; i < n; i++) { maxStep = Math.max(maxStep, Math.abs(dc[i] - prev)); prev = dc[i]; }
    }
    expect(prev).toBeLessThan(0.06);
    expect(maxStep).toBeLessThan(0.05);
    eq.setGains(0, 0, 0);
    for (let b = 0; b < 200 && !eq.isBypassed(); b++) { dc.fill(1); eq.process([dc], 1, n); }
    expect(eq.isBypassed()).toBe(true);
  });

  it('keine Allokation pro Block: Puffer werden in-place bearbeitet', () => {
    const eq = new DeskChannelEq(48000);
    eq.setGains(-10, 3, 4);
    const l = new Float32Array(128).fill(0.5), r = new Float32Array(128).fill(0.5);
    const bufs = [l, r];
    eq.process(bufs, 2, 128);
    expect(bufs[0]).toBe(l);
    expect(l[127]).not.toBe(0.5);
    expect(l).toEqual(r);
  });
});

const SR = 48000, BLOCK = 128, BLOCKS = 60;
const tone = (b: number, i: number): number => 0.2 * (Math.sin((2 * Math.PI * 60 * (b * BLOCK + i)) / SR) + Math.sin((2 * Math.PI * 9000 * (b * BLOCK + i)) / SR));
const ctxAt = (b: number): IProcessingContext => ({ sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR });

function renderMonitor(low: number, mid: number, high: number): number[] {
  const g = new V2MonitorGraph(SR, BLOCK);
  g.setChannelEq('channel1', low, mid, high);
  const out: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) buf[i] = tone(b, i);
    g.setSourceBuffer('channel1', [buf]);
    g.render(ctxAt(b));
    out.push(...g.mainBus.outputs[0].buffer![0]);
  }
  return out;
}

function renderBackend(low: number, mid: number, high: number): number[] {
  const p = withLimiterOff(new BackendMainProcessors(SR));
  const out: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const src = new Float32Array(BLOCK * 2);
    for (let i = 0; i < BLOCK; i++) { const v = Math.fround(tone(b, i)); src[2 * i] = v; src[2 * i + 1] = v; }
    const r = p.process(new Map([['desk1', src]]), {
      mixer: { active: true, epoch: 1, parameters: { sources: { desk1: { gain: 1, pan: 0, filter: 0, deskSend: 0, low, mid, hi: high } }, fxMacro: 0, buildMacro: 0, fxLock: false } },
    });
    for (let i = 0; i < BLOCK; i++) out.push(r[2 * i]);
  }
  return out;
}

const rms = (x: number[]): number => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));

describe('DJ-Kanal-EQ · Monitor/Backend-Main-Parität', () => {
  it('Low-Kill und High-Boost klingen an beiden Enden gleich und hörbar', () => {
    const mon = renderMonitor(-26, 0, 6);
    const be = renderBackend(-26, 0, 6);
    let maxDiff = 0;
    for (let i = 0; i < be.length; i++) maxDiff = Math.max(maxDiff, Math.abs(mon[i] - be[i]));
    expect(maxDiff).toBeLessThan(1e-5);
    const dry = renderMonitor(0, 0, 0);
    expect(rms(mon.map((v, i) => v - dry[i]))).toBeGreaterThan(0.01);
  });

  it('neutral ist an beiden Enden bitgleich zum Zustand ohne EQ', () => {
    const g = new V2MonitorGraph(SR, BLOCK);
    expect(renderMonitor(0, 0, 0)).toEqual((() => {
      const out: number[] = [];
      for (let b = 0; b < BLOCKS; b++) {
        const buf = new Float32Array(BLOCK);
        for (let i = 0; i < BLOCK; i++) buf[i] = tone(b, i);
        g.setSourceBuffer('channel1', [buf]);
        g.render(ctxAt(b));
        out.push(...g.mainBus.outputs[0].buffer![0]);
      }
      return out;
    })());
    const p = withLimiterOff(new BackendMainProcessors(SR));
    const ref = withLimiterOff(new BackendMainProcessors(SR));
    for (let b = 0; b < 4; b++) {
      const src = new Float32Array(BLOCK * 2).map((_, k) => Math.fround(tone(b, k >> 1)));
      const mk = (eq: boolean) => ({ mixer: { active: true, epoch: 1, parameters: { sources: { desk1: { gain: 1, pan: 0, filter: 0, deskSend: 0, ...(eq ? { low: 0, mid: 0, hi: 0 } : {}) } }, fxMacro: 0, buildMacro: 0, fxLock: false } } });
      expect(Array.from(p.process(new Map([['desk1', src]]), mk(true)))).toEqual(Array.from(ref.process(new Map([['desk1', src.slice()]]), mk(false))));
    }
  });
});

const channel = (p: Record<string, unknown> = {}) => ({ trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0, pan: 0, fader: 1, mute: false, solo: false, cue: false, xf: 'T', input: 'title', ...p });
const desk = (ch: Record<string, unknown> = {}) => ({ channels: Array.from({ length: 8 }, (_, i) => channel(i === 1 ? ch : {})), xfd: 0.5, curve: 'smooth', macros: { flt: 0, fx: 0, build: 0 } });

describe('DJ-Kanal-EQ · Pult-Stand in der Session (nur Halter)', () => {
  it('Halter-Stand erreicht Backend-Main; Nicht-Halter wird abgewiesen', async () => {
    const runtime = createSessionRuntime();
    await runtime.acquirePluginLock('mixer', 'a');
    expect(runtime.session.setPluginSettings('mixer', 'a', { desk: desk({ hi: -26, mid: 3, low: -10 }) }).ok).toBe(true);
    expect(runtime.session.setPluginSettings('mixer', 'b', { desk: desk({ hi: 6, mid: 6, low: 6 }) }).ok).toBe(false);
    const backend = (mainProcessorSnapshot(runtime.session, runtime.delegations).mixer!.parameters.sources as Record<string, Record<string, number>>).desk2;
    expect([backend.hi, backend.mid, backend.low]).toEqual([-26, 3, -10]);
    const stored = runtime.session.snapshot().pluginSettings.mixer?.settings.desk;
    const v = deskChannelValues(stored, 1);
    expect([v.hi, v.mid, v.low]).toEqual([-26, 3, -10]);
  });
});

describe('Pad-Regler je Deck = Kanalzug', () => {
  it('Regler 1–6 → Trim, Hi, Mid, Low, Color/Filter, FX-Send (keine Deck-Rate)', () => {
    expect(DESK_PAD_KNOBS.map(k => k.field)).toEqual(['trim', 'hi', 'mid', 'low', 'filter', 'send']);
    expect(DESK_PAD_KNOBS.map(k => k.label)).toEqual(['Trim', 'Hi', 'Mid', 'Low', 'Color', 'FX']);
    expect(deskPadPatch(1, -40)).toEqual({ hi: -26 });
    expect(deskPadPatch(0, 20)).toEqual({ trim: 12 });
    expect(deskPadPatch(4, -0.5)).toEqual({ filter: -0.5 });
    expect(deskPadPatch(5, 2)).toEqual({ send: 1 });
    expect(deskPadPatch(6, 0)).toBeNull();
    expect(deskPadPatch(2, Number.NaN)).toBeNull();
  });
});
