/**
 * TODO 2.1 „Send je Kanal – lokaler Monitor": V2-Monitor hat dieselbe Send/Return-
 * Struktur wie der Backend-Main (deskSend·Makro 2 → FX-Bus → effectMONK → Return).
 */
import { describe, expect, it } from 'vitest';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { planMonitorRouting } from '../src/core/audio/monitorRouting';
import type { IProcessingContext } from '../src/core/audio/types';
import { mainProcessorActive, monitorSendEffectState } from '../src/core/audio/monitorSendState';

const SR = 48000;
const BLOCK = 128;
const BLOCKS = 40;
const FX = { wet: 0.6, feedback: 0.4, rate: 0.7, depth: 0.5, bits: 16, sampleReduction: 1 };
const tone = (b: number, i: number): number => 0.2 * Math.sin((2 * Math.PI * 330 * (b * BLOCK + i)) / SR);
const ctxAt = (b: number): IProcessingContext => ({ sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR });

/** Rendert den Monitor; liefert die Main-Summe (vor Master-Kette) und den Cue-Bus. */
function renderMonitor(setup: (g: V2MonitorGraph) => void) {
  const g = new V2MonitorGraph(SR, BLOCK);
  setup(g);
  const sum: number[] = [], cue: number[] = [], main: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const buf = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) buf[i] = tone(b, i);
    g.setSourceBuffer('channel1', [buf]);
    const r = g.render(ctxAt(b));
    sum.push(...g.mainBus.outputs[0].buffer![0]);
    cue.push(...(r.cue?.[0] ?? new Float32Array(BLOCK)));
    main.push(...(r.main?.[0] ?? new Float32Array(BLOCK)));
  }
  return { sum, cue, main };
}

/** Backend-Main mit derselben Post-Pan-Quelle (Monitor-Pan Mitte = cos(π/4)). */
function renderBackend(deskSend: number, macro: number) {
  const p = new BackendMainProcessors(SR);
  const k = Math.cos(Math.PI / 4);
  const out: number[] = [];
  for (let b = 0; b < BLOCKS; b++) {
    const src = new Float32Array(BLOCK * 2);
    for (let i = 0; i < BLOCK; i++) { const v = Math.fround(Math.fround(tone(b, i)) * Math.fround(k)); src[2 * i] = v; src[2 * i + 1] = v; }
    const r = p.process(new Map([['drop', src]]), {
      mixer: { active: true, epoch: 1, parameters: { sources: { drop: { gain: 1, pan: 0, filter: 0, deskSend } }, fxMacro: macro, buildMacro: 0, fxLock: false } },
      effect: { active: true, epoch: 1, parameters: FX },
    });
    for (let i = 0; i < BLOCK; i++) out.push(r[2 * i]);
  }
  return out;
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
    const p = new BackendMainProcessors(SR);
    const k = Math.cos(Math.PI / 4);
    let maxDiff = 0;
    for (let b = 0; b < BLOCKS; b++) {
      const src = new Float32Array(BLOCK * 2);
      for (let i = 0; i < BLOCK; i++) { const v = Math.fround(Math.fround(tone(b, i)) * Math.fround(k)); src[2 * i] = v; src[2 * i + 1] = v; }
      const r = p.process(new Map([['drop', src]]), {
        mixer: { active: true, epoch: 1, parameters: { sources: { drop: { gain: 1, pan: 0, filter: 0, sendEffect: 0.5 } }, fxMacro: 0, buildMacro: 0, fxLock: false } },
        effect: { active: true, epoch: 1, parameters: FX },
      });
      for (let i = 0; i < BLOCK; i++) maxDiff = Math.max(maxDiff, Math.abs(mon.sum[b * BLOCK + i] - r[2 * i]));
    }
    expect(maxDiff).toBeLessThan(1e-5);
  });
});
