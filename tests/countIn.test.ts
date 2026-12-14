import { describe, expect, it } from 'vitest';
import {
  barLengthFrames,
  computeCountInPlan,
  countInBarsFromSettings,
  countInDisplay,
} from '../src/core/audio/live/countIn';
import {
  COUNT_IN_EVENT_BEAT,
  COUNT_IN_EVENT_DONE,
  COUNT_IN_EVENT_NONE,
} from '../src/core/audio/live/V2Metronome';
import { V2SampleClock, type V2ScheduledStep } from '../src/core/audio/live/V2SampleClock';
import { V2SinkEngine } from '../src/core/audio/live/V2SinkEngine';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import type { IProcessingContext } from '../src/core/audio/types';

const SR = 48000;
const BLOCK = 128;
const BPM = 120;

interface RunResult {
  beats: number[];
  beatRemaining: number[];
  doneFrame: number | null;
  onsets: number[];
  /** Erste Eins der Transport-Uhr (= `transport-started`-Frame). */
  originFrame: number;
}

/**
 * Bildet den v2SinkProcessor nach (Transport-Uhr → onStep → Engine-Render),
 * Metronom AUS. Bei `armAt` wird der Vorzähler scharf geschaltet, bei
 * `cancelAt` abgebrochen. Liefert Schläge, Aufnahmestart und Klick-Onsets.
 */
function run(opts: { timeSignature: string; bars: 1 | 2; armAt: number; cancelAt?: number; seconds: number }): RunResult {
  const engine = new V2SinkEngine(SR, BLOCK);
  const m = engine.metronome;
  m.setEnabled(false);
  m.setVolume(1);
  m.setTimeSignature(opts.timeSignature);
  m.resetBar();
  const clock = new V2SampleClock({ sampleRate: SR, stepCount: 16, bpm: BPM, swing: 0 });
  clock.playing = true;
  const out: V2ScheduledStep[] = Array.from({ length: 8 }, () => ({ step: 0, frame: 0, time: 0, swing: 0, gate: 0, secondsPerStep: 0 }));
  const ctx: IProcessingContext = { sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: 0 };
  const res: RunResult = { beats: [], beatRemaining: [], doneFrame: null, onsets: [], originFrame: -1 };
  let armed = false;
  let cancelled = false;
  let silentRun = 1000;
  const blocks = Math.ceil((opts.seconds * SR) / BLOCK);
  for (let b = 0; b < blocks; b++) {
    const frame0 = b * BLOCK;
    if (!armed && frame0 >= opts.armAt) { m.armCountIn(opts.bars); armed = true; }
    if (!cancelled && opts.cancelAt !== undefined && frame0 >= opts.cancelAt) { m.cancelCountIn(); cancelled = true; }
    const n = clock.processBlockInto(frame0, BLOCK, out);
    for (let k = 0; k < n; k++) {
      if (res.originFrame < 0 && out[k].step === 0) res.originFrame = out[k].frame;
      m.onStep(out[k].step, out[k].frame - frame0, 0, out[k].frame);
      const ev = m.takeCountInEvent();
      if (ev === COUNT_IN_EVENT_BEAT) { res.beats.push(m.countInEventFrame); res.beatRemaining.push(m.countInEventRemaining); }
      else if (ev === COUNT_IN_EVENT_DONE) res.doneFrame = m.countInEventFrame;
      else expect(ev).toBe(COUNT_IN_EVENT_NONE);
    }
    ctx.currentTime = frame0 / SR;
    const left = engine.render(ctx)[0];
    for (let i = 0; i < BLOCK; i++) {
      if (Math.abs(left[i]) > 1e-4) {
        if (silentRun > 200) res.onsets.push(frame0 + i);
        silentRun = 0;
      } else silentRun++;
    }
  }
  return res;
}

describe('TODO 2.6 I2 – Count-in', () => {
  const cases = [
    { sig: '4/4', beats: 4 },
    { sig: '3/4', beats: 3 },
    { sig: '6/8', beats: 6 },
  ] as const;

  for (const { sig, beats } of cases) {
    for (const bars of [1, 2] as const) {
      it(`${sig}, ${bars} Takt(e): Start = nächste Taktgrenze + N Takte, Klicks = ${beats}×N`, () => {
        const barFrames = barLengthFrames(BPM, sig, SR);
        const armAt = Math.round(barFrames * 1.3); // mitten im zweiten Takt
        const r = run({ timeSignature: sig, bars, armAt, seconds: ((3 + bars) * barFrames) / SR + 0.2 });
        const origin = r.originFrame;
        const plan = computeCountInPlan({ armFrame: armAt, barOriginFrame: origin, bpm: BPM, timeSignature: sig, bars, sampleRate: SR });
        // armAt liegt im zweiten Takt → Vorzähler ab der dritten Eins.
        expect(plan.countInStartFrame).toBeCloseTo(origin + 2 * barFrames, 6);
        expect(plan.recordStartFrame).toBeCloseTo(origin + (2 + bars) * barFrames, 6);
        expect(plan.clicks).toBe(beats * bars);

        expect(r.beats.length).toBe(beats * bars);
        expect(r.beats[0]).toBe(Math.round(plan.countInStartFrame));
        expect(r.doneFrame).toBe(Math.round(plan.recordStartFrame));
        // Metronom aus: hörbar sind genau die Vorzähler-Klicks.
        expect(r.onsets.length).toBe(beats * bars);
        expect(r.onsets[0]).toBe(r.beats[0]);
        // Anzeige N..1 je Takt.
        const shown = r.beatRemaining.map((rem) => countInDisplay(rem, beats));
        const expected = Array.from({ length: beats * bars }, (_, i) => beats - (i % beats));
        expect(shown).toEqual(expected);
      });
    }
  }

  it('Anforderung genau auf der Eins zählt ab dieser Eins', () => {
    const p = computeCountInPlan({ armFrame: 96000, barOriginFrame: 0, bpm: BPM, timeSignature: '4/4', bars: 1, sampleRate: SR });
    expect(p.countInStartFrame).toBe(96000);
    expect(p.recordStartFrame).toBe(192000);
  });

  it('Abbruch während des Vorzählens: kein Aufnahmestart, keine weiteren Klicks', () => {
    const barFrames = barLengthFrames(BPM, '4/4', SR);
    const armAt = Math.round(barFrames * 0.5);
    const r = run({ timeSignature: '4/4', bars: 2, armAt, cancelAt: Math.round(barFrames * 1.6), seconds: 5 * barFrames / SR });
    expect(r.doneFrame).toBeNull();
    expect(r.beats.length).toBeLessThan(8);
    expect(r.onsets.length).toBe(r.beats.length);
  });

  it('Einstellung bleibt im Session-Plugin-Stand (Standard aus)', () => {
    const T0 = 1_700_000_000_000;
    const s = new AuthoritativeSession();
    expect(countInBarsFromSettings(s.getPluginSettings('record')?.settings)).toBe(0);
    s.acquireLock('record', 'u1', T0);
    expect(s.setPluginSettings('record', 'u1', { inputSource: 'MASTER_OUT', countInBars: 2 }, T0 + 1).ok).toBe(true);
    // Fremde dürfen nicht schreiben (Halter-Lock).
    expect(s.setPluginSettings('record', 'u2', { countInBars: 1 }, T0 + 2).ok).toBe(false);
    s.releaseLock('record', 'u1', T0 + 3);
    const restored = AuthoritativeSession.restore(JSON.parse(JSON.stringify(s.serialize(T0 + 4))));
    expect(countInBarsFromSettings(restored.getPluginSettings('record')?.settings)).toBe(2);
    expect(countInBarsFromSettings({ countInBars: 7 })).toBe(0);
  });
});
