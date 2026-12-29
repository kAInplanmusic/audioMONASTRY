import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  barStartSeconds, barStartSixteenth, sanitizeTempoMap, sixteenthToBarCount, tempoMapMessage, tempoSegments, tempoChangesInWindow,
} from '../src/core/audio/live/meter';
import { V2SampleClock } from '../src/core/audio/live/V2SampleClock';
import { V2Metronome } from '../src/core/audio/live/V2Metronome';
import { buildSmf } from '../src/utils/smfWriter';
import { sharedClockPosition } from '../src/core/audio/live/sharedTransportClock';
import { TempoMapEditor, addTempoChange, addTempoRamp, removeTempoChange } from '../src/components/mixer/TempoMapEditor';
import { restoreState } from '../src/components/mixer/MixerDesk';
import { barsToMs } from '../src/core/drop/DropTemplateGenerator';

const SR = 48000;
const MAP = [{ bar: 3, bpm: 90, timeSig: '3/4' as const }, { bar: 5, bpm: 150, timeSig: '7/8' as const }];

/** Lässt die Uhr laufen und liefert die Frames aller Steps. */
function runClock(clock: V2SampleClock, frames: number): { abs: number; frame: number }[] {
  const out: { abs: number; frame: number }[] = [];
  const buf = Array.from({ length: 8 }, () => ({ step: 0, frame: 0, time: 0, swing: 0, gate: 0, secondsPerStep: 0, absStep: 0 }));
  for (let f = 0; f < frames; f += 128) {
    const n = clock.processBlockInto(f, 128, buf);
    for (let k = 0; k < n; k++) out.push({ abs: buf[k].absStep!, frame: buf[k].frame });
  }
  return out;
}

describe('TODO 2.6 I4 Tempo-Map', () => {
  it('sanitize: sortiert, Takt ≥ 2, BPM begrenzt', () => {
    expect(sanitizeTempoMap([{ bar: 5, bpm: 999, timeSig: '7/8' }, { bar: 1, bpm: 100 }, { bar: 3, bpm: 90, timeSig: 'x' }]))
      .toEqual([{ bar: 3, bpm: 90, timeSig: '4/4' }, { bar: 5, bpm: 300, timeSig: '7/8' }]);
  });

  it('Bar-N-Position über Wechsel', () => {
    const segs = tempoSegments(MAP, 120, '4/4');
    expect(barStartSixteenth(3, segs)).toBe(32);
    expect(barStartSixteenth(5, segs)).toBe(32 + 24);
    expect(barStartSixteenth(6, segs)).toBe(56 + 14);
    expect(barStartSeconds(3, segs)).toBeCloseTo(4, 12);
    expect(barStartSeconds(5, segs)).toBeCloseTo(4 + 24 * (15 / 90), 12);
    expect(sixteenthToBarCount(56 + 2, segs)).toEqual({ bar: 5, beat: 2 });
  });

  it('Audio-Uhr: Step am Taktanfang liegt sample-genau auf der Map-Zeit', () => {
    const clock = new V2SampleClock({ sampleRate: SR, bpm: 120 });
    const msg = tempoMapMessage(MAP, '4/4');
    clock.setTempoTable(msg.tempoStarts, msg.tempoBpms, msg.tempoCount);
    clock.playing = true;
    const steps = runClock(clock, SR * 10);
    const segs = tempoSegments(MAP, 120, '4/4');
    const f0 = steps[0].frame;
    for (const bar of [2, 3, 4, 5, 6]) {
      const s = steps.find((x) => x.abs === barStartSixteenth(bar, segs))!;
      expect(Math.abs(s.frame - f0 - barStartSeconds(bar, segs) * SR)).toBeLessThanOrEqual(1);
    }
  });

  it('leere Map: Frames bitgleich zum bisherigen Verhalten', () => {
    const a = new V2SampleClock({ sampleRate: SR, bpm: 128 });
    const b = new V2SampleClock({ sampleRate: SR, bpm: 128 });
    b.setTempoTable([], [], 0);
    a.playing = b.playing = true;
    expect(runClock(b, SR * 3)).toEqual(runClock(a, SR * 3));
  });

  it('Metronom: Eins und Schläge im neuen Takt/Tempo', () => {
    const m = new V2Metronome(SR);
    m.setTimeSignature('4/4');
    const msg = tempoMapMessage(MAP, '4/4');
    m.setMeterTable(msg.tempoStarts, msg.tempoNums, msg.tempoDens, msg.tempoCount);
    m.setEnabled(true);
    const clock = new V2SampleClock({ sampleRate: SR, bpm: 120 });
    clock.setTempoTable(msg.tempoStarts, msg.tempoBpms, msg.tempoCount);
    clock.playing = true;
    const steps = runClock(clock, SR * 12);
    const clicks: { abs: number; frame: number }[] = [];
    for (const s of steps) {
      const before = (m as unknown as { qCount: number }).qCount;
      m.onStep(s.abs % 16, 0, 0, s.frame, s.abs);
      if ((m as unknown as { qCount: number }).qCount > before) clicks.push(s);
      m.mixInto(new Float32Array(128), null, 128);
    }
    // 3/4 ab 16tel 32: Klicks bei 32, 36, 40 (Eins), 44, 48, 52 (Eins) … 7/8 ab 56: alle 2 Steps.
    const in34 = clicks.filter((c) => c.abs >= 32 && c.abs < 56).map((c) => c.abs);
    expect(in34).toEqual([32, 36, 40, 44, 48, 52]);
    const in78 = clicks.filter((c) => c.abs >= 56 && c.abs < 70).map((c) => c.abs);
    expect(in78).toEqual([56, 58, 60, 62, 64, 66, 68]);
    // Klickabstand im 3/4-Segment = Viertel bei 90 BPM.
    const c32 = clicks.find((c) => c.abs === 32)!;
    const c36 = clicks.find((c) => c.abs === 36)!;
    expect(Math.abs(c36.frame - c32.frame - (60 / 90) * SR)).toBeLessThanOrEqual(1);
  });

  it('SMF: mehrere Tempo- und Taktart-Metaereignisse', () => {
    const segs = tempoSegments(MAP, 120, '4/4');
    const changes = tempoChangesInWindow(segs, 0, 0, 20);
    expect(changes.map((c) => c.bpm)).toEqual([120, 90, 150]);
    const smf = Array.from(buildSmf({ bpm: 120, timeSignature: [4, 4], tempoChanges: changes }));
    const count = (a: number, b: number) => smf.filter((v, i) => v === 0xff && smf[i + 1] === a && smf[i + 2] === b).length;
    expect(count(0x51, 3)).toBe(3);
    expect(count(0x58, 4)).toBe(3);
    // ohne Map bytegleich
    expect(buildSmf({ bpm: 120, timeSignature: [4, 4], tempoChanges: [] })).toEqual(buildSmf({ bpm: 120, timeSignature: [4, 4] }));
  });

  it('gemeinsame Phase integriert über die Map', () => {
    const st = { playing: true, bpm: 120, anchorServerMs: 0, anchorStep: 0, stepCount: 16 as const, epoch: 0 };
    expect(sharedClockPosition(st, 4000, { tempoMap: MAP, timeSignature: '4/4' })).toBeCloseTo(32, 9);
    expect(sharedClockPosition(st, 4000 + 1000, { tempoMap: MAP, timeSignature: '4/4' })).toBeCloseTo(32 + 6, 9);
    expect(sharedClockPosition(st, 4000)).toBe(32);
  });

  it('Halter-only: Editor für Nicht-Halter gesperrt; leere Map nicht im Desk-Stand', () => {
    const html = renderToStaticMarkup(React.createElement(TempoMapEditor, { map: MAP, bpm: 120, timeSig: '4/4', disabled: true, onChange: () => {} }));
    expect(html.match(/<button[^>]*disabled/g)?.length).toBe(4);
    expect('tempoMap' in restoreState({ desk: { timeSig: '4/4' } })).toBe(false);
    expect(restoreState({ desk: { tempoMap: MAP } }).tempoMap).toEqual(MAP);
    expect(removeTempoChange(addTempoChange(MAP, { bar: 9, bpm: 100, timeSig: '4/4' }), 9)).toEqual(MAP);
  });

  it('Rampe: ein Wechsel je Takt bis zum Ziel, Taktarten bleiben, zu lange Rampe wird abgelehnt', () => {
    const map = [{ bar: 5, bpm: 100, timeSig: '3/4' as const }, { bar: 20, bpm: 90, timeSig: '4/4' as const }];
    expect(addTempoRamp(map, { bar: 4, bars: 4, target: 140 }, 120, '4/4')).toEqual([
      { bar: 4, bpm: 125, timeSig: '4/4' }, { bar: 5, bpm: 130, timeSig: '3/4' },
      { bar: 6, bpm: 135, timeSig: '3/4' }, { bar: 7, bpm: 140, timeSig: '3/4' }, map[1],
    ]);
    expect(addTempoRamp(map, { bar: 4, bars: 32, target: 140 }, 120, '4/4')).toHaveLength(32);
    expect(addTempoRamp(map, { bar: 21, bars: 31, target: 140 }, 120, '4/4')).toBeNull();
    const html = renderToStaticMarkup(React.createElement(TempoMapEditor, { map, bpm: 120, timeSig: '4/4', disabled: false, onChange: () => {} }));
    expect(html).toContain('Tempoverlauf: Takt 1 120 BPM, Takt 5 100 BPM, Takt 20 90 BPM');
  });

  it('I3: barsToMs 4/4 bitgleich, 3/4 kürzer', () => {
    expect(barsToMs(4, 128)).toBe((4 * 240000) / 128);
    expect(barsToMs(1, 120, '3/4')).toBe(1500);
  });
});
