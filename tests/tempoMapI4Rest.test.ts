import { describe, expect, it } from 'vitest';
import {
  barStartSeconds, barStartSixteenth, barsDurationFrom, tempoAtBar, tempoAtSeconds, tempoMapMessage, tempoScheduleFrom, tempoSegments,
} from '../src/core/audio/live/meter';
import { V2SampleClock } from '../src/core/audio/live/V2SampleClock';
import { COUNT_IN_EVENT_BEAT, COUNT_IN_EVENT_DONE, V2Metronome } from '../src/core/audio/live/V2Metronome';
import { countInDisplay } from '../src/core/audio/live/countIn';
import { quantizeCapture } from '../src/core/capture/quantizeCapture';
import type { CaptureEvent } from '../src/core/capture/eventCaptureLog';
import { planSync, syncInputFromTempo, type SyncPlanInput } from '../src/core/mixer/deckControls';
import { punchContextFrames } from '../src/core/capture/takeLanes';
import { buildDropPrompt, generateDeterministicDrop } from '../src/core/drop/DropTemplateGenerator';

const SR = 48000;
const MAP = [{ bar: 3, bpm: 90, timeSig: '3/4' as const }, { bar: 5, bpm: 150, timeSig: '7/8' as const }];
const SEGS = tempoSegments(MAP, 120, '4/4');

describe('TODO 2.6 I4-Rest: Main-Thread folgt der Tempo-Map', () => {
  it('Tempo/Taktart an Transportzeit und Takt, Zeitplan der Wechsel', () => {
    expect(tempoAtSeconds(1, SEGS)).toMatchObject({ bpm: 120, timeSig: '4/4', segmentSeconds: 1, segmentBar: 1 });
    const t = tempoAtSeconds(barStartSeconds(3, SEGS) + 0.5, SEGS);
    expect(t).toMatchObject({ bpm: 90, timeSig: '3/4', segmentBar: 3 });
    expect(t.segmentSeconds).toBeCloseTo(0.5, 12);
    expect(tempoAtBar(4, SEGS)).toEqual({ bpm: 90, timeSig: '3/4' });
    expect(tempoAtBar(7, SEGS)).toEqual({ bpm: 150, timeSig: '7/8' });
    const sched = tempoScheduleFrom(SEGS, 10, 10 + 1);
    expect(sched.map((s) => s.bpm)).toEqual([90, 150]);
    expect(sched[0].atSec).toBeCloseTo(14, 12);
  });

  it('Folger-Abgleich integriert exakt über einen Wechsel; ohne Map linear bitgleich', () => {
    const clock = new V2SampleClock({ sampleRate: SR, bpm: 120 });
    const msg = tempoMapMessage(MAP, '4/4');
    clock.setTempoTable(msg.tempoStarts, msg.tempoBpms, msg.tempoCount);
    // Von 16tel 30 (120 BPM) über den Wechsel bei 32 (90 BPM): 2 × 0,125 s + 1 s.
    const frames = (2 * 0.125 + 1) * SR;
    expect(clock.advancePosition(30, frames)).toBeCloseTo(32 + 1 / (15 / 90), 9);
    // Zweiter Wechsel bei 56 (150 BPM).
    const t0 = barStartSeconds(1, SEGS);
    const pos = clock.advancePosition(0, (barStartSeconds(6, SEGS) - t0) * SR);
    expect(pos).toBeCloseTo(barStartSixteenth(6, SEGS), 6);

    const plain = new V2SampleClock({ sampleRate: SR, bpm: 128 });
    const sps = (SR * 60) / 128 / 4;
    for (const [p, f] of [[3.25, 1000], [0, 48000], [7, -300]] as const) {
      expect(plain.advancePosition(p, f)).toBe(p + f / sps);
    }
  });

  it('Count-in über einen Taktartwechsel endet exakt auf der Eins', () => {
    // Vorzähler 2 Takte ab Takt 2 (4/4) → Takt 3 ist 3/4: Eins der Aufnahme = Takt 4.
    const m = new V2Metronome(SR);
    m.setTimeSignature('4/4');
    const msg = tempoMapMessage(MAP, '4/4');
    m.setMeterTable(msg.tempoStarts, msg.tempoNums, msg.tempoDens, msg.tempoCount);
    let done = -1;
    const beats: number[] = [];
    for (let abs = 0; abs < 80; abs++) {
      if (abs === 1) m.armCountIn(2);
      m.onStep(abs % 16, 0, 0, abs, abs);
      const ev = m.takeCountInEvent();
      if (ev === COUNT_IN_EVENT_BEAT) beats.push(m.countInEventRemaining);
      if (ev === COUNT_IN_EVENT_DONE && done < 0) done = m.countInEventFrame;
      m.mixInto(new Float32Array(128), null, 128);
    }
    expect(done).toBe(barStartSixteenth(4, SEGS));
    // Rest-Klicks: laufender Takt exakt, Folgetakte in dessen Taktart geschätzt;
    // die Anzeige je Takt (4-3-2-1, 3-2-1) stimmt.
    expect(beats).toEqual([8, 7, 6, 5, 3, 2, 1]);
    expect(beats.map((r, i) => countInDisplay(r, i < 4 ? 4 : 3))).toEqual([4, 3, 2, 1, 3, 2, 1]);
  });

  it('Count-in ohne Map: unverändert Schläge/Takt × N', () => {
    const m = new V2Metronome(SR);
    m.setTimeSignature('4/4');
    let done = -1;
    const beats: number[] = [];
    for (let abs = 0; abs < 64; abs++) {
      if (abs === 1) m.armCountIn(2);
      m.onStep(abs % 16, 0, 0, abs, abs);
      const ev = m.takeCountInEvent();
      if (ev === COUNT_IN_EVENT_BEAT) beats.push(m.countInEventRemaining);
      if (ev === COUNT_IN_EVENT_DONE && done < 0) done = m.countInEventFrame;
      m.mixInto(new Float32Array(128), null, 128);
    }
    expect(beats).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect(done).toBe(48);
  });

  it('Capture-Quantisierung folgt Taktart und Tempo an der Eingabeposition', () => {
    const start = 100;
    const ev = (sec: number): CaptureEvent => ({ time: start + sec, kind: 'trigger', track: 'channel1', note: -1, velocity: 1 } as CaptureEvent);
    // Takt 3 (3/4, 90 BPM) Step 5 und Takt 4 Step 1 (leicht verfrüht).
    const s3 = barStartSeconds(3, SEGS);
    const q = quantizeCapture([ev(s3 + 4 * (15 / 90)), ev(barStartSeconds(4, SEGS) - 0.01)], 120, { transportStartSec: start, timeSignature: '4/4', tempoMap: MAP });
    expect(q.bars.length).toBe(2);
    expect(q.bars[0].channel1[4]).toBe(true);
    expect(q.bars[1].channel1[0]).toBe(true);
    expect(q.gridStartSec).toBeCloseTo(start + s3, 9);
    expect(q.stepSec).toBeCloseTo(15 / 90, 12);
    // Leere Map: identisch zur bisherigen Regel.
    const evs = [ev(0.3), ev(1.1), ev(2.6)];
    expect(quantizeCapture(evs, 120, { transportStartSec: start, timeSignature: '4/4', tempoMap: [] }))
      .toEqual(quantizeCapture(evs, 120, { transportStartSec: start, timeSignature: '4/4' }));
  });

  it('Deck-SYNC: Ziel = Master-Tempo an der Position, Phase ab Segment-Eins', () => {
    const input: SyncPlanInput = {
      trackBpm: 100, masterBpm: 120, grid: null, deckPosition: 0, deckPlaying: false,
      masterSeconds: 9, masterPlaying: true, timeSignature: '4/4',
    };
    expect(syncInputFromTempo(input, null)).toBe(input);
    expect(syncInputFromTempo(input, { bpm: 90, timeSig: '3/4', segmentSeconds: 1, mapped: false })).toBe(input);
    const mapped = syncInputFromTempo(input, { bpm: 96, timeSig: '3/4', segmentSeconds: 1.5, mapped: true });
    expect(mapped).toMatchObject({ masterBpm: 96, timeSignature: '3/4', masterSeconds: 1.5 });
    expect(planSync(mapped)?.rate).toBeCloseTo(0.96, 9);
  });

  it('Punch-Länge über die Map; ohne Map unverändert', () => {
    const dur = barsDurationFrom(barStartSeconds(2, SEGS), 2, SEGS);
    expect(dur).toBeCloseTo(2 + 3 * (60 / 90), 12);
    // Punch auf absoluter Taktposition (J2): Länge = Map-Dauer ab Takt 2.
    const w = punchContextFrames({ range: { inBar: 2, outBar: 4 }, transportStartFrame: 1000, bpm: 120, timeSignature: '4/4', tempoMap: MAP, sampleRate: SR })!;
    expect(w.outFrame - w.inFrame).toBe(Math.round(dur * SR));
    expect(punchContextFrames({ range: { inBar: 1, outBar: 3 }, transportStartFrame: 1000, bpm: 120, timeSignature: '4/4', sampleRate: SR }))
      .toEqual({ inFrame: 1000, outFrame: 1000 + 4 * SR });
  });

  it('Drop: Projekt-Taktart fließt in barsToMs; ohne Angabe bitgleich 4/4', () => {
    const req = { userPrompt: 'riser', bpm: 120, style: 'moderate' as const };
    expect(generateDeterministicDrop({ ...req, timeSignature: '4/4' })).toEqual(generateDeterministicDrop(req));
    expect(buildDropPrompt({ ...req, timeSignature: '3/4' })).toContain('(6000 ms)');
    expect(buildDropPrompt(req)).toContain('(8000 ms)');
    expect(generateDeterministicDrop({ ...req, timeSignature: '3/4' }).dropDuration).toBe(3000);
  });
});
