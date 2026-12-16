/**
 * TODO 2.6 I3: alle Takt-Konsumenten lesen die Projekt-Taktart über `meter.ts`.
 * 4/4 bleibt bitgleich zum bisherigen Verhalten; 3/4, 6/8, 7/8 je Konsument.
 */
import { describe, expect, it } from 'vitest';
import {
  barLengthBeats, barLengthSixteenths, barSecondsAt, smfClocksPerClick, stepToBarCount, timeSignatureTuple,
} from '../src/core/audio/live/meter';
import { barLengthFrames } from '../src/core/audio/live/countIn';
import { phaseSyncPosition } from '../src/core/mixer/deckTempo';
import { planSync } from '../src/core/mixer/deckControls';
import { barSeconds } from '../src/core/capture/eventCaptureLog';
import { captureGridOrigin, quantizeCapture } from '../src/core/capture/quantizeCapture';
import type { CaptureEvent } from '../src/core/capture/eventCaptureLog';
import { movesToLane, stepToBarBeat } from '../src/core/automation/captureAutomation';
import { captureRangeToSteps } from '../src/core/automation/automationSession';
import { buildSmf } from '../src/utils/smfWriter';
import { ClockBridge, quantizationBeats } from '../src/core/drop/ClockBridge';
import { DropContextAnalyzer } from '../src/core/drop/DropContextAnalyzer';
import { barsToMs, buildDropPrompt, generateDeterministicDrop } from '../src/core/drop/DropTemplateGenerator';
import { dropDurationSeconds } from '../server/dropAudio';

const METERS = ['3/4', '6/8', '7/8'] as const;

describe('meter helpers', () => {
  it('bar lengths', () => {
    expect(barLengthBeats('4/4')).toBe(4);
    expect(barLengthBeats('3/4')).toBe(3);
    expect(barLengthBeats('6/8')).toBe(3);
    expect(barLengthBeats('7/8')).toBe(3.5);
    expect(barLengthBeats(undefined)).toBe(4);
    expect(barLengthSixteenths('7/8')).toBe(14);
    expect(barSecondsAt(120, '6/8')).toBe(1.5);
    expect(timeSignatureTuple('6/8')).toEqual([6, 8]);
  });
  it('4/4 bit-identical to old formulas', () => {
    for (const bpm of [87.3, 120, 133.7, 174]) {
      expect(barSecondsAt(bpm, '4/4')).toBe((60 / bpm) * 4);
      expect(barSeconds(bpm)).toBe((60 / bpm) * 4);
      expect(barLengthFrames(bpm, '4/4', 48000)).toBe(4 * ((60 / bpm) * 48000 * 1));
      expect(barLengthFrames(bpm, '7/8', 44100)).toBe(7 * ((60 / bpm) * 44100 * 0.5));
    }
  });
});

describe('SYNC next bar (deckTempo/planSync)', () => {
  const base = { deckPosition: 10.2, trackBpm: 120, firstBeatSec: 0, beatsPerBar: 4, masterSeconds: 3.1, masterBpm: 120 };
  it('4/4 project equals grid-based result', () => {
    expect(phaseSyncPosition({ ...base, timeSignature: '4/4' })).toBe(phaseSyncPosition(base));
  });
  it.each(METERS)('%s: deck lands on the master bar phase', (ts) => {
    const target = phaseSyncPosition({ ...base, timeSignature: ts })!;
    const bar = barLengthBeats(ts);
    const mod = (a: number) => ((a % bar) + bar) % bar;
    expect(mod((target * 120) / 60)).toBeCloseTo(mod((base.masterSeconds * 120) / 60), 9);
    expect(Math.abs(target - base.deckPosition)).toBeLessThanOrEqual((bar / 2) * 0.5 + 1e-9);
  });
  it('planSync forwards the project meter', () => {
    const grid = { version: 1, sampleRate: 48000, bpm: 120, firstBeatOffsetSamples: 0, beatsPerBar: 4, confidence: 1 } as never;
    const p = { trackBpm: 120, masterBpm: 120, grid, deckPosition: 10.2, deckPlaying: true, masterSeconds: 3.1, masterPlaying: true };
    expect(planSync({ ...p, timeSignature: '6/8' })!.seekTo).toBe(phaseSyncPosition({ ...base, timeSignature: '6/8' }));
    expect(planSync({ ...p, timeSignature: '4/4' })!.seekTo).toBe(planSync(p)!.seekTo);
  });
});

const ev = (time: number): CaptureEvent => ({ time, kind: 'trigger', track: 'channel1', note: -1, velocity: 1 } as CaptureEvent);

describe('capture quantize (sequencer)', () => {
  it('4/4 unchanged with explicit meter', () => {
    const events = [ev(0.01), ev(0.5), ev(2.26)];
    expect(quantizeCapture(events, 120, { timeSignature: '4/4', transportStartSec: 0 })).toEqual(quantizeCapture(events, 120, { transportStartSec: 0 }));
  });
  it.each(METERS)('%s: bar boundary follows the meter', (ts) => {
    const bar = barSecondsAt(120, ts);
    const q = quantizeCapture([ev(0), ev(bar)], 120, { timeSignature: ts, transportStartSec: 0 });
    expect(q.bars.length).toBe(2);
    expect(q.bars[1].channel1[0]).toBe(true);
    expect(q.stepSec).toBeCloseTo(0.125, 12);
    expect(captureGridOrigin(bar + 0.01, 120, 0, ts)).toBeCloseTo(bar, 12);
  });
});

describe('automation bar math', () => {
  it('4/4 unchanged', () => {
    expect(stepToBarBeat(37)).toEqual({ bar: 3, beat: 2.25 });
    expect(stepToBarBeat(37, '4/4')).toEqual(stepToBarBeat(37));
    expect(captureRangeToSteps({ kind: 'bars', fromBar: 2, toBar: 3 }, 0, '4/4')).toEqual({ fromStep: 16, toStep: 48 });
  });
  it('3/4, 6/8, 7/8', () => {
    expect(stepToBarCount(12, '3/4')).toEqual({ bar: 2, beat: 1 });
    expect(stepToBarCount(14, '6/8')).toEqual({ bar: 2, beat: 2 });
    expect(stepToBarCount(13, '7/8')).toEqual({ bar: 1, beat: 7.5 });
    expect(captureRangeToSteps({ kind: 'bars', fromBar: 2, toBar: 2 }, 0, '7/8')).toEqual({ fromStep: 14, toStep: 28 });
    expect(captureRangeToSteps({ kind: 'last', bars: 2 }, 100, '6/8')).toEqual({ fromStep: 76, toStep: 100 });
    const lane = movesToLane([{ serverMs: 0, step: 24, userId: 'u', path: 'a', value: 1 }, { serverMs: 1, step: 30, userId: 'u', path: 'a', value: 2 }],
      { pluginId: 'eq', path: 'a', fromStep: 24, toStep: 30, bpm: 120, timeSignature: '3/4' });
    expect(lane!.start).toEqual({ bar: 3, beat: 1 });
  });
});

describe('SMF time signature meta event', () => {
  const meta = (smf: Uint8Array): number[] => {
    for (let i = 0; i < smf.length - 6; i++) if (smf[i] === 0xff && smf[i + 1] === 0x58 && smf[i + 2] === 4) return Array.from(smf.slice(i + 3, i + 7));
    return [];
  };
  it('4/4, 3/4, 6/8, 7/8', () => {
    expect(meta(buildSmf({ bpm: 120, events: [] }))).toEqual([4, 2, 24, 8]);
    expect(meta(buildSmf({ bpm: 120, timeSignature: [3, 4], events: [] }))).toEqual([3, 2, 24, 8]);
    expect(meta(buildSmf({ bpm: 120, timeSignature: [6, 8], events: [] }))).toEqual([6, 3, 36, 8]);
    expect(meta(buildSmf({ bpm: 120, timeSignature: [7, 8], events: [] }))).toEqual([7, 3, 12, 8]);
    expect(smfClocksPerClick('4/4')).toBe(24);
  });
});

describe('drop quantize (ClockBridge) and DropContextAnalyzer', () => {
  it('4/4 unchanged', () => {
    expect(quantizationBeats('4bar')).toBe(16);
    expect(ClockBridge.barToMs(3, 128)).toBe((3 * 240000) / 128);
    expect(ClockBridge.msToBar(5000, 128)).toBe((5000 * 128) / 240000);
  });
  it.each(METERS)('%s: next bar and bar counter', (ts) => {
    const c = new ClockBridge();
    c.initialize(120, 48000);
    c.setTimeSignature(ts);
    const barFrames = barLengthFrames(120, ts, 48000);
    c.updateClock(barFrames + 100, true);
    expect(c.getClockState().currentBar).toBe(1);
    expect(c.getSamplesToNextBar()).toBe(Math.ceil(barFrames - 100));
    expect(ClockBridge.barToMs(1, 120, ts)).toBeCloseTo(barSecondsAt(120, ts) * 1000, 9);
  });
  it.each(METERS)('%s: analyzer keeps project meter', (ts) => {
    expect(new DropContextAnalyzer().analyzeCurrentMix(120, [], [], 0.5, undefined, ts).timeSignature).toBe(ts);
  });
  it('analyzer normalizes invalid to 4/4', () => {
    expect(new DropContextAnalyzer().analyzeCurrentMix(120, [], [], 0.5, undefined, '9/16').timeSignature).toBe('4/4');
  });
});

describe('drop lengths in project meter (DropTemplateGenerator, drop-audio)', () => {
  it('4/4 bitgleich zur alten Formel', () => {
    for (const bpm of [97, 128, 174]) {
      expect(barsToMs(4, bpm)).toBe((4 * 240000) / bpm);
      expect(barsToMs(4, bpm, '4/4')).toBe((4 * 240000) / bpm);
      expect(dropDurationSeconds(bpm, 8, undefined, '4/4')).toBe(dropDurationSeconds(bpm, 8));
      expect(dropDurationSeconds(bpm, 8)).toBe(Number(Math.min(60, Math.max(10, (8 * 4 * 60) / bpm)).toFixed(2)));
    }
    const req = { userPrompt: 'x', bpm: 128 };
    expect(generateDeterministicDrop({ ...req, timeSignature: '4/4' })).toEqual(generateDeterministicDrop(req));
    expect(buildDropPrompt({ ...req, timeSignature: '4/4' })).toBe(buildDropPrompt(req));
  });
  it.each(METERS)('%s: Taktlänge aus meter.ts', (ts) => {
    expect(barsToMs(1, 120, ts)).toBeCloseTo(barSecondsAt(120, ts) * 1000, 9);
    const d = generateDeterministicDrop({ userPrompt: 'x', bpm: 120, timeSignature: ts });
    expect(d.dropDuration).toBe(Math.round(barsToMs(2, 120, ts)));
    expect(buildDropPrompt({ userPrompt: 'x', bpm: 120, timeSignature: ts })).toContain(`(${Math.round(barsToMs(4, 120, ts))} ms)`);
    // 16 Takte bei 60 BPM: 3/4 → 48 s, 6/8 → 48 s, 7/8 → 56 s (4/4 wäre 64 → 60 begrenzt).
    expect(dropDurationSeconds(60, 16, undefined, ts)).toBe(Number((16 * barLengthBeats(ts)).toFixed(2)));
  });
});
