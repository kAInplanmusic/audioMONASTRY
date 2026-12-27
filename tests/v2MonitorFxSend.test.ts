/**
 * TODO 2.1 „Send je Kanal – lokaler Monitor": V2-Monitor hat dieselbe Send/Return-
 * Struktur wie der Backend-Main (deskSend·Makro 2 → FX-Bus → effectMONK → Return).
 */
import { describe, expect, it } from 'vitest';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { planMonitorRouting } from '../src/core/audio/monitorRouting';
import type { IProcessingContext } from '../src/core/audio/types';
import { MacroLatch } from '../src/core/mixer/macroCurves';
import { mainProcessorActive, monitorSendEffectState } from '../src/core/audio/monitorSendState';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

const SR = 48000;
const BLOCK = 128;
const BLOCKS = 40;
const FX = { wet: 0.6, feedback: 0.4, rate: 0.7, depth: 0.5, bits: 16, sampleReduction: 1 };
const tone = (b: number, i: number): number => 0.2 * Math.sin((2 * Math.PI * 330 * (b * BLOCK + i)) / SR);
const ctxAt = (b: number): IProcessingContext => ({ sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR });

/** Rendert den Monitor; liefert die Main-Summe (vor Master-Kette) und den Cue-Bus. */
function renderMonitor(setup: (g: V2MonitorGraph) => void, perBlock?: (g: V2MonitorGraph, b: number) => void) {
  const g = new V2MonitorGraph(SR, BLOCK);
  setup(g);
  const sum: number[] = [], sumR: number[] = [], cue: number[] = [], main: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    perBlock?.(g, b);
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) buf[i] = tone(b, i);
    g.setSourceBuffer('channel1', [buf]);
    const r = g.render(ctxAt(b));
    sum.push(...g.mainBus.outputs[0].buffer![0]);
    sumR.push(...g.mainBus.outputs[0].buffer![1]);
    cue.push(...(r.cue?.[0] ?? new Float32Array(BLOCK)));
    main.push(...(r.main?.[0] ?? new Float32Array(BLOCK)));
  }
  return { sum, sumR, cue, main };
}

/** Backend-Main mit derselben Quelle (gleiches Pan-Gesetz, kein Ausgleich nötig). */
function renderBackend(deskSend: number, macro: number | ((b: number) => { fxMacro: number; fxLock: boolean }), pan = 0, effect = true) {
  const p = withLimiterOff(new BackendMainProcessors(SR));
  const out: number[] = [], outR: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const src = new Float32Array(BLOCK * 2);
    for (let i = 0; i < BLOCK; i++) { const v = Math.fround(tone(b, i)); src[2 * i] = v; src[2 * i + 1] = v; }
    const m = typeof macro === 'function' ? macro(b) : { fxMacro: macro, fxLock: false };
    const r = p.process(new Map([['drop', src]]), {
      mixer: { active: true, epoch: 1, parameters: { sources: { drop: { gain: 1, pan, filter: 0, deskSend } }, fxMacro: m.fxMacro, buildMacro: 0, fxLock: m.fxLock } },
      ...(effect ? { effect: { active: true, epoch: 1, parameters: FX } } : {}),
    });
    for (let i = 0; i < BLOCK; i++) { out.push(r[2 * i]); outR.push(r[2 * i + 1]); }
  }
  return Object.assign(out, { right: outR });
}

const rms = (x: number[]): number => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));

describe('TODO 2.1 · FX-Send/Return im lokalen Monitor', () => {
  it('liefert dieselbe Summe inkl. Return wie der Backend-Main (gleiche Effektparameter)', () => {
    const mon = renderMonitor((g) => { g.setChannelSend('channel1', 0.5); g.setSendMacro(0.8); g.setSendEffect(true, FX); });
    const be = renderBackend(0.5, 0.8);
    const dry = renderMonitor(() => undefined).sum;
    let maxDiff = 0;
    for (let i = 0; i < be.length; i++) maxDiff = Math.max(maxDiff, Math.abs(mon.sum[i] - be[i]));
    expect(maxDiff).toBeLessThan(1e-5);
    // Return vorhanden: Summe weicht hörbar vom trockenen Signal ab.
    const ret = mon.sum.map((v, i) => v - dry[i]);
    expect(rms(ret)).toBeGreaterThan(1e-3);
  });

  it('Send 0 (oder Makro 2 = 0) ist bitgleich zum Zustand ohne Send', () => {
    const before = renderMonitor(() => undefined);
    const zeroSend = renderMonitor((g) => { g.setChannelSend('channel1', 0); g.setSendMacro(1); g.setSendEffect(true, FX); });
    const zeroMacro = renderMonitor((g) => { g.setChannelSend('channel1', 1); g.setSendMacro(0); g.setSendEffect(true, FX); });
    const noEffect = renderMonitor((g) => { g.setChannelSend('channel1', 1); g.setSendMacro(1); });
    expect(zeroSend.main).toEqual(before.main);
    expect(zeroMacro.main).toEqual(before.main);
    expect(noEffect.main).toEqual(before.main);
  });

  it('Cue-Anteil bleibt ohne FX-Send', () => {
    const setPlan = (g: V2MonitorGraph) => g.applyMonitorPlan(planMonitorRouting({ mode: 'MON', cueTracks: { channel1: 1 } } as never));
    const before = renderMonitor(setPlan);
    const withSend = renderMonitor((g) => { setPlan(g); g.setChannelSend('channel1', 1); g.setSendMacro(1); g.setSendEffect(true, FX); });
    expect(withSend.cue).toEqual(before.cue);
    expect(rms(withSend.main.map((v, i) => v - before.main[i]))).toBeGreaterThan(0);
  });
});

describe('TODO 2.1 · Send-Zustand aus der Session (wie Backend-Main)', () => {
  const settings = { effect: { backendMain: FX }, mixer: { backendMain: { sources: { drop: { sendEffect: 0.5 } } } } };
  const state = (mode: string, owner: string | null, delegation: { expiresAt: number } | null = null) => monitorSendEffectState({
    state: mode, owner, delegation, effectSettings: settings.effect, mixerSettings: settings.mixer, now: 1000,
  });

  it('effectMONK OFF → kein Monitor-Return (auch mit Halter)', () => {
    const s = state('OFF', 'u1');
    expect(s.active).toBe(false);
    const before = renderMonitor(() => undefined);
    const off = renderMonitor((g) => { g.setChannelSend('channel1', 1); g.setSendMacro(1); g.setSendEffect(s.active, s.params, s.sourceSends); });
    expect(off.main).toEqual(before.main);
  });

  it('Moduswechsel: PRO mit Halter / AUTO_AI mit gültiger Delegation aktiv, sonst nicht', () => {
    expect(state('PRO', 'u1').active).toBe(true);
    expect(state('PRO', null).active).toBe(false);
    expect(state('AUTO_AI', null, { expiresAt: 2000 }).active).toBe(true);
    expect(state('AUTO_AI', null, { expiresAt: 500 }).active).toBe(false);
    expect(state('AUTO_AI', 'u2', { expiresAt: 2000 }).active).toBe(false);
    expect(mainProcessorActive('effect', 'PRO', 'u1', false)).toBe(true);
    // Umschalten im laufenden Graphen: OFF → PRO erzeugt Return, zurück auf OFF rampt aus.
    const g = new V2MonitorGraph(SR, BLOCK);
    const on = state('PRO', 'u1');
    g.setSendEffect(on.active, on.params, on.sourceSends);
    const off = state('OFF', null);
    for (let b = 0; b < 4; b++) { const buf = new Float32Array(BLOCK).fill(0.1); g.setSourceBuffer('channel1', [buf]); g.render(ctxAt(b)); }
    expect(g.fxSendReturn.outputs[0].buffer).not.toBeNull();
    g.setSendEffect(off.active, off.params, off.sourceSends);
    for (let b = 4; b < 8; b++) { const buf = new Float32Array(BLOCK).fill(0.1); g.setSourceBuffer('channel1', [buf]); g.render(ctxAt(b)); }
    expect(g.fxSendReturn.outputs[0].buffer).toBeNull();
  });

  it('Quell-Send `sendEffect` (drop → channel1) wie Backend-Main', () => {
    const s = state('PRO', 'u1');
    expect(s.sourceSends[0]).toBe(0.5);
    const mon = renderMonitor((g) => g.setSendEffect(s.active, s.params, s.sourceSends));
    const p = withLimiterOff(new BackendMainProcessors(SR));
    let maxDiff = 0;
    for (let b = 0; b < BLOCKS; b++) {
      const src = new Float32Array(BLOCK * 2);
      for (let i = 0; i < BLOCK; i++) { const v = Math.fround(tone(b, i)); src[2 * i] = v; src[2 * i + 1] = v; }
      const r = p.process(new Map([['drop', src]]), {
        mixer: { active: true, epoch: 1, parameters: { sources: { drop: { gain: 1, pan: 0, filter: 0, sendEffect: 0.5 } }, fxMacro: 0, buildMacro: 0, fxLock: false } },
        effect: { active: true, epoch: 1, parameters: FX },
      });
      for (let i = 0; i < BLOCK; i++) maxDiff = Math.max(maxDiff, Math.abs(mon.sum[b * BLOCK + i] - r[2 * i]));
    }
    expect(maxDiff).toBeLessThan(1e-5);
  });
});

describe('Betreiber 2026-12-14 · Monitor klingt wie PA (Pan-Gesetz, FX LOCK)', () => {
  const maxAbs = (a: number[], b: number[]): number => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);

  it.each([0, -1, 1, -0.5, 0.5])('Pan %s: Monitor = Backend-Main (L und R, ohne Effekt)', (pan) => {
    const mon = renderMonitor((g) => (g as unknown as { pans: Map<string, { pan: { setValue(v: number): void } }> }).pans.get('channel1')!.pan.setValue(pan));
    const be = renderBackend(0, 0, pan, false);
    expect(maxAbs(mon.sum, be)).toBeLessThan(1e-6);
    expect(maxAbs(mon.sumR, be.right)).toBeLessThan(1e-6);
  });

  it('Pan Mitte = Einheit (L = R = Quelle)', () => {
    const mon = renderMonitor(() => undefined);
    for (let i = 0; i < BLOCK * 4; i++) {
      const v = Math.fround(tone(Math.floor(i / BLOCK), i % BLOCK));
      expect(mon.sum[i]).toBeCloseTo(v, 7);
      expect(mon.sumR[i]).toBeCloseTo(v, 7);
    }
  });

  it('FX LOCK friert Makro 2 im Monitor exakt wie im Backend-Main ein und zieht nach', () => {
    // Makro 0,8 → Lock → Makro 0,1 (gesperrt) → Entsperren (nachziehen).
    const seq = (b: number) => ({ fxMacro: b < 10 ? 0.8 : 0.1, fxLock: b >= 5 && b < 25 });
    const be = renderBackend(0.5, seq);
    const latch = new MacroLatch('fx');
    const mon = renderMonitor((g) => { g.setChannelSend('channel1', 0.5); g.setSendEffect(true, FX); }, (g, b) => {
      const m = seq(b);
      if (latch.update(m.fxMacro, m.fxLock)) g.setSendMacro(latch.applied);
    });
    expect(maxAbs(mon.sum, be)).toBeLessThan(1e-5);
    // Gegenprobe: ohne Lock weicht der Monitor im gesperrten Bereich ab.
    const free = renderBackend(0.5, (b) => ({ fxMacro: seq(b).fxMacro, fxLock: false }));
    expect(maxAbs(free, be)).toBeGreaterThan(1e-4);
  });

  it('MacroLatch: erster Wert gilt auch gesperrt, Build-Makro ebenso', () => {
    const l = new MacroLatch('build');
    expect(l.update(0.9, true)).toBe(true);
    expect(l.update(0.1, true)).toBe(false);
    expect(l.applied).toBe(0.9);
    expect(l.update(0.1, false)).toBe(true);
    l.reset();
    expect(Number.isNaN(l.applied)).toBe(true);
  });

  it('Backend-Main Standardwerte bitgleich zum festen Referenzpfad (Pan linear, Mitte 1)', () => {
    for (const pan of [0, 0.5, -0.5]) {
      const be = renderBackend(0, 0, pan, false);
      for (let b = 0; b < BLOCKS; b++) for (let i = 0; i < BLOCK; i++) {
        const v = Math.fround(tone(b, i));
        expect(be[b * BLOCK + i]).toBe(Math.fround(v * (pan > 0 ? 1 - pan : 1)));
        expect(be.right[b * BLOCK + i]).toBe(Math.fround(v * (pan < 0 ? 1 + pan : 1)));
      }
    }
  });
});

describe('TODO 2.1 · acht volle Kanäle im lokalen Monitor', () => {
  it('Main bleibt mit vollem Send unter dem Ceiling, ohne dass die harte Sicherung eingreift', () => {
    const g = new V2MonitorGraph(SR, BLOCK);
    g.setSendMacro(1); g.setSendEffect(true, FX);
    const ceiling = Math.pow(10, -1 / 20);
    let sumPeak = 0, mainPeak = 0;
    for (let c = 1; c <= 8; c++) g.setChannelSend(`channel${c}` as never, 1);
    for (let b = 0; b < SR / BLOCK; b++) {
      for (let c = 1; c <= 8; c++) {
        // Je Kanal ein eigener Ton plus gemeinsamer Bass, Spitze −1 dBFS.
        const buf = Float32Array.from({ length: BLOCK }, (_, i) => {
          const x = (2 * Math.PI * (b * BLOCK + i)) / SR;
          return ceiling * (0.6 * Math.sin(x * 55) + 0.4 * Math.sin(x * 110 * c));
        });
        g.setSourceBuffer(`channel${c}` as never, [buf]);
      }
      const main = g.render(ctxAt(b)).main!;
      for (const ch of g.mainBus.outputs[0].buffer!) for (const v of ch) sumPeak = Math.max(sumPeak, Math.abs(v));
      for (const ch of main) for (const v of ch) mainPeak = Math.max(mainPeak, Number.isFinite(v) ? Math.abs(v) : Infinity);
    }
    expect(sumPeak, 'die Summe liegt weit über Vollaussteuerung').toBeGreaterThan(2);
    expect(mainPeak).toBeLessThanOrEqual(ceiling + 1e-6);
    expect(mainPeak, 'und wird nicht leise gerechnet').toBeGreaterThan(0.7);
    const limiter = g as unknown as { masterMastering: { limiterGainReductionDb: number; safetyClipCount: number } };
    expect(limiter.masterMastering.safetyClipCount).toBe(0);
  });
});
