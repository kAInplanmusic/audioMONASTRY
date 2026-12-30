import { describe, expect, it } from 'vitest';
import { SettingsTimeline } from '../server/backendMainSettingsTimeline';
import type { MainProcessorSnapshot } from '../server/backendMainProcessors';

const RATE = 96_000, BLOCK = RATE / 100;
const snap = (gain: number, o: { master?: number; epoch?: string; active?: boolean; eq?: number; filter?: string } = {}): MainProcessorSnapshot => ({
  mixer: { active: o.active ?? true, epoch: o.epoch ?? 'a', parameters: { sources: { desk1: { gain, mode: o.filter ?? 'lp' } }, masterLevel: o.master ?? 1 } },
  eq: { active: true, epoch: 'e', parameters: { preampDb: o.eq ?? 0 } },
});
const gainOf = (s: MainProcessorSnapshot) => (s.mixer!.parameters.sources as Record<string, { gain: number; mode: string }>).desk1;

describe('Einstellungen im Takt des Tons (Backend-Main)', () => {
  it('ein Schnitt gilt genau für den Ton, der mit ihm eintrifft', () => {
    const t = new SettingsTimeline(RATE, snap(1));
    t.noteAudio(RATE * 1.2, 0);
    t.push(snap(0, { eq: -6 }), 0);
    const before = t.at(RATE * 1.2 - BLOCK, BLOCK), after = t.at(RATE * 1.2, BLOCK);
    expect([gainOf(before).gain, before.eq!.parameters.preampDb]).toEqual([1, 0]);
    expect([gainOf(after).gain, after.eq!.parameters.preampDb]).toEqual([0, -6]);
  });

  it('ohne laufenden Ton wirkt eine Einstellung sofort', () => {
    const t = new SettingsTimeline(RATE, snap(1));
    t.push(snap(0.5), 4800);
    expect(gainOf(t.at(4800, BLOCK)).gain).toBe(0.5);
    // Der Ton ist seit über einer halben Sekunde weg.
    t.noteAudio(4800 + RATE, 4800);
    t.push(snap(0.2), RATE);
    expect(gainOf(t.at(RATE, BLOCK)).gain).toBe(0.2);
  });

  it('eine Fahrt aus 100-ms-Ständen läuft gleichmäßig', () => {
    // Die erste, winzige Bewegung geht sofort raus, danach alle 100 ms ein Stand.
    const t = new SettingsTimeline(RATE, snap(1.0001)), values: number[] = [];
    for (let frame = 0; frame < RATE * 2; frame += BLOCK) {
      t.noteAudio(frame + RATE, frame);
      const i = frame / (RATE / 10);
      if (Number.isInteger(i) && i <= 10) t.push(snap(1 - i / 10), frame);
      values.push(gainOf(t.at(frame, BLOCK)).gain);
    }
    const steps = values.slice(1).map((v, i) => values[i] - v);
    expect(Math.max(...steps)).toBeLessThan(0.0101);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(-1e-9);
    // Beginn eine Sekunde nach dem ersten Stand, Ende eine Sekunde nach dem letzten.
    expect(values.findIndex((v) => v < 1)).toBe(100);
    expect(values.findIndex((v) => v < 1e-9)).toBe(199);
  });

  it('Widerruf und Main-Pegel warten nie; Unveränderliches springt erst mit dem zweiten Stand', () => {
    const t = new SettingsTimeline(RATE, snap(1));
    t.noteAudio(RATE, 0);
    t.push(snap(0.5, { master: 0.1, epoch: 'b', active: false, filter: 'hp' }), 0);
    const now = t.at(0, BLOCK);
    expect(now.mixer).toMatchObject({ active: false, epoch: 'b', parameters: { masterLevel: 0.1 } });
    expect(gainOf(now)).toEqual({ gain: 1, mode: 'lp' });
    expect(gainOf(t.at(RATE, BLOCK))).toEqual({ gain: 0.5, mode: 'hp' });
  });

  it('gleicher Stand ergibt dasselbe Objekt (kein neuer Speicher je Block)', () => {
    const t = new SettingsTimeline(RATE, snap(1));
    expect(t.at(0, BLOCK)).toBe(t.at(BLOCK, BLOCK));
  });
});
