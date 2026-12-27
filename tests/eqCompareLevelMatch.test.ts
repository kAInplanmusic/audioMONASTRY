/**
 * TODO 2.4 C1: pegelgleicher A/B (LUFS-Ausgleich) und Delta-Solo des Haupt-EQ.
 */
import { describe, expect, it } from 'vitest';
import { CompareWindow, EqLevelMatch, eqCompareGainDb, eqSessionSettings, EQ_COMPARE_TRANSIENT_KEYS } from '../src/components/eqCompare';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { EQ_BAND_COUNT } from '../shared/eqBands';
import type { IProcessingContext } from '../src/core/audio/types';

const SR = 48000;
const BLOCK = 128;

function render(graph: V2MonitorGraph, blocks = 40): number[] {
  const out: number[] = [];
  for (let b = 0; b < blocks; b++) {
    const buf = new Float32Array(BLOCK);
    // Pegel wie vor dem linearen Pan-Gesetz (Mitte = 1, früher 0,707): 0,1·cos(π/4) am Bus.
    for (let i = 0; i < BLOCK; i++) buf[i] = 0.1 * Math.SQRT1_2 * Math.sin((2 * Math.PI * 1000 * (b * BLOCK + i)) / SR);
    graph.setSourceBuffer('channel1', [buf]);
    const ctx: IProcessingContext = { sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR };
    const r = graph.render(ctx);
    out.push(...(r.main?.[0] ?? new Float32Array(BLOCK)));
  }
  return out;
}

describe('TODO 2.4 C1 · Lautheitsausgleich', () => {
  it('rechnet den Ausgleich aus zwei LUFS-Werten und klemmt auf ±12 dB', () => {
    expect(eqCompareGainDb(-14, -17)).toBe(3);
    expect(eqCompareGainDb(-14, -10.5)).toBe(-3.5);
    expect(eqCompareGainDb(-10, -40)).toBe(12);
    expect(eqCompareGainDb(-40, -10)).toBe(-12);
    expect(eqCompareGainDb(-14, -70)).toBe(0);
    expect(eqCompareGainDb(null, -14)).toBe(0);
    expect(eqCompareGainDb(Number.NaN, -14)).toBe(0);
  });

  it('misst ohne aktiven Ausgleich und zieht B auf A', () => {
    const lm = new EqLevelMatch();
    lm.record('A', -14, 0);
    lm.record('B', -12, -2); // gemessen hinter −2 dB Ausgleich → roh −10
    expect(lm.measured('B')).toBe(-10);
    expect(lm.gainFor('B')).toBe(-4);
    expect(lm.gainFor('A')).toBe(0);
  });

  it.each([500, 100])('regelt trotz 3-s-Messfenster auf den richtigen Wert und pendelt nicht (Takt %i ms)', (tick) => {
    // Streckenmodell: LUFS-S = Leistungsmittel der letzten 3 s hinter dem Ausgleich.
    const size = 3000 / tick;
    const history: number[] = new Array(size).fill(10 ** (-20 / 10));
    const lm = new EqLevelMatch();
    let applied = 0;
    const gains: number[] = [];
    const play = (slot: 'A' | 'B', lufs: number, seconds: number) => {
      const win = new CompareWindow(tick);
      applied = lm.gainFor(slot);
      for (let t = 0; t < (seconds * 1000) / tick; t++) {
        history.shift(); history.push(10 ** ((lufs + applied) / 10));
        const metered = 10 * Math.log10(history.reduce((a, b) => a + b, 0) / size);
        const inWindow = win.push(applied);
        if (inWindow !== null) lm.record(slot, metered, inWindow);
        const next = lm.gainFor(slot);
        if (Math.abs(next - applied) >= 0.5) applied = next;
        gains.push(applied);
      }
    };
    play('A', -30, 5);
    play('B', -22, 12);
    expect(gains.at(-1)).toBeCloseTo(-8, 1);
    // Genau ein Schritt von 0 auf den Zielwert, keine falschen Zwischenwerte.
    expect(new Set(gains)).toEqual(new Set([0, gains.at(-1)]));
    play('A', -30, 4);
    play('B', -22, 1);
    expect(gains.at(-1), 'zweiter Wechsel: sofort richtig').toBeCloseTo(-8, 1);
  });

  it('Vergleichsende stellt den vorherigen Vorpegel und Klang exakt wieder her', () => {
    const gains = new Array(EQ_BAND_COUNT).fill(0);
    gains[5] = 6;
    const ref = new V2MonitorGraph();
    ref.setMasterEqBands(gains, -3.5);
    const g = new V2MonitorGraph();
    g.setMasterEqBands(gains, -3.5);
    const a = render(ref);
    const b0 = render(g);
    expect(b0).toEqual(a);
    g.setMasterEqCompare(6, false);
    ref.setMasterEqCompare(6, false);
    render(g); render(ref);
    g.setMasterEqCompare(0, false);
    ref.setMasterEqCompare(0, false);
    render(g, 2); render(ref, 2); // Rampe
    expect(g.getMasterEqPreampDb()).toBe(-3.5);
    expect(g.getMasterEqBands()).toEqual(gains);
    // Ausgleich wirkt hinter der Kette: nach dem Ende identisch zur Referenz ohne Vergleich.
    const withEnded = render(g);
    const without = render(ref);
    expect(withEnded).toEqual(without);
  });

  it('Ausgleich wirkt als Pegel (+6 dB ≈ ×2)', () => {
    const g = new V2MonitorGraph();
    g.setMasterEqBands(new Array(EQ_BAND_COUNT).fill(0), 0);
    const dry = render(g);
    g.setMasterEqCompare(6, false);
    render(g, 2);
    const wet = render(g);
    const pk = (x: number[]) => Math.max(...x.map(Math.abs));
    expect(pk(wet) / pk(dry)).toBeCloseTo(Math.pow(10, 6 / 20), 2);
  });
});

describe('TODO 2.4 C1 · Delta-Solo', () => {
  it('Delta eines flachen EQ ist Stille', () => {
    const g = new V2MonitorGraph();
    g.setMasterEqBands(new Array(EQ_BAND_COUNT).fill(0), 0);
    g.setMasterEqCompare(0, true);
    const out = render(g);
    expect(out.every((v) => v === 0)).toBe(true);
  });

  it('Delta eines angehobenen Bandes ist hörbar', () => {
    const gains = new Array(EQ_BAND_COUNT).fill(0).map(() => 6);
    const g = new V2MonitorGraph();
    g.setMasterEqBands(gains, 0);
    g.setMasterEqCompare(0, true);
    const out = render(g);
    expect(Math.max(...out.map(Math.abs))).toBeGreaterThan(0.01);
  });
});

describe('TODO 2.4 C1 · Settings ohne Vergleich', () => {
  it('Session-Settings enthalten keinen Vergleichs-Pegel', () => {
    const leaky = {
      gains: [0], qs: [1], power: true, preampDb: -2, ab: { slot: 'A' as const, other: null },
      compareGainDb: 4, deltaSolo: true, levelMatch: true,
    };
    const s = eqSessionSettings(leaky) as Record<string, unknown>;
    for (const k of EQ_COMPARE_TRANSIENT_KEYS) expect(s).not.toHaveProperty(k);
    expect(s.preampDb).toBe(-2);
    expect(JSON.stringify(s)).not.toMatch(/compare|delta|levelMatch/i);
  });
});
