import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CAPTURE_RDP_TOLERANCE,
  ParameterCaptureStore,
  captureHolderWrite,
  commitCapturedAutomation,
  diffNumericLeaves,
  importCapturedLane,
  stepToBarBeat,
  thinPoints,
} from '../src/core/automation/captureAutomation';
import { AutomationTimeline } from '../src/core/audio/state/automationTimeline';
import { msPerStep, type SharedClockState } from '../src/core/audio/live/sharedTransportClock';

const clock: SharedClockState = { playing: true, bpm: 120, anchorServerMs: 0, anchorStep: 0, stepCount: 16, epoch: 1 };
const STEP_MS = msPerStep(120); // 125 ms

describe('J4 Capture Automation', () => {
  it('Ring ist in Kapazität und Zeitfenster begrenzt', () => {
    const store = new ParameterCaptureStore({ capacity: 8, windowMs: 1000 });
    for (let i = 0; i < 50; i += 1) store.record('eq', 'u1', { g: i - 1 }, { g: i }, i * 10, clock);
    expect(store.size('eq')).toBe(8);
    expect(store.moves('eq', 490).map((m) => m.value)).toEqual([42, 43, 44, 45, 46, 47, 48, 49]);
    expect(store.moves('eq', 1460).map((m) => m.value)).toEqual([46, 47, 48, 49]);
    const limited = new ParameterCaptureStore({ maxPlugins: 2 });
    for (const p of ['a', 'b', 'c']) limited.record(p, 'u1', { x: 0 }, { x: 1 }, 0, clock);
    expect(limited.pluginCount()).toBe(2);
  });

  it('erfasst nur numerische Änderungen, nicht bei stehendem Transport und nicht die Mixer-Clock', () => {
    expect(diffNumericLeaves({ a: 1, b: { c: 2 }, s: 'x' }, { a: 1, b: { c: 3 }, s: 'y' })).toEqual([{ path: 'b.c', value: 3 }]);
    const store = new ParameterCaptureStore();
    expect(store.record('eq', 'u1', { g: 0 }, { g: 1 }, 0, { ...clock, playing: false })).toBe(0);
    expect(store.record('eq', 'u1', { g: 0 }, { g: 1 }, 0, null)).toBe(0);
    expect(store.record('mixer', 'u1', { clock: { anchorStep: 0 }, xf: 0 }, { clock: { anchorStep: 4 }, xf: 1 }, 0, clock)).toBe(1);
    expect(store.moves('mixer', 0).map((m) => m.path)).toEqual(['xf']);
  });

  it('nur der Halter erfasst und übernimmt', () => {
    const store = new ParameterCaptureStore();
    const base = { pluginId: 'eq', before: { g: 0 }, after: { g: 1 }, serverMs: 0, clock };
    expect(captureHolderWrite(store, { ...base, userId: 'u2', lockOwner: 'u1', delegated: false })).toBe(0);
    expect(captureHolderWrite(store, { ...base, userId: 'u1', lockOwner: 'u1', delegated: true })).toBe(0);
    expect(captureHolderWrite(store, { ...base, userId: 'u1', lockOwner: null, delegated: false })).toBe(0);
    expect(captureHolderWrite(store, { ...base, userId: 'u1', lockOwner: 'u1', delegated: false })).toBe(1);
    const request = { pluginId: 'eq', path: 'g', fromStep: 0, toStep: 16, bpm: 120 };
    expect(commitCapturedAutomation(store, { userId: 'u2', lockOwner: 'u1', nowMs: 0, request })).toEqual({ ok: false, reason: 'not-owner' });
    expect(commitCapturedAutomation(store, { userId: 'u1', lockOwner: 'u1', nowMs: 0, request: { ...request, bpm: Number.NaN } })).toEqual({ ok: false, reason: 'invalid' });
    expect(commitCapturedAutomation(store, { userId: 'u1', lockOwner: 'u1', nowMs: 0, request: { ...request, path: 'q' } })).toEqual({ ok: false, reason: 'empty' });
    expect(commitCapturedAutomation(store, { userId: 'u1', lockOwner: 'u1', nowMs: 0, request }).ok).toBe(true);
  });

  it('Lane hat korrektes Transport-Timing relativ zum Bereichsbeginn', () => {
    const store = new ParameterCaptureStore();
    // Bewegungen bei Step 16 (Takt 2), 20 (Takt 2 Schlag 2), 32 (Takt 3), 40 (außerhalb).
    const steps = [16, 20, 32, 40];
    steps.forEach((step, i) => store.record('eq', 'u1', { g: -1 }, { g: i * 10 }, step * STEP_MS, clock));
    const out = commitCapturedAutomation(store, { userId: 'u1', lockOwner: 'u1', nowMs: 40 * STEP_MS, request: { pluginId: 'eq', path: 'g', fromStep: 16, toStep: 32, bpm: 120, min: 0, max: 100 } });
    if (!out.ok) throw new Error(out.reason);
    expect(out.result.start).toEqual({ bar: 2, beat: 1 });
    expect(out.result.lane.nodeId).toBe('eq');
    expect(out.result.lane.parameterId).toBe('g');
    // Musikalische Zeit: Punktzeiten/Länge in 16teln relativ zum Bereichsbeginn.
    expect(out.result.timeBase).toBe('step');
    expect(out.result.lane.points.map((p) => [p.timeSec, p.value])).toEqual([[0, 0], [4, 10], [16, 20]]);
    expect(out.result.lane.lengthSec).toBe(16);
    expect(stepToBarBeat(20)).toEqual({ bar: 2, beat: 2 });
    const tl = new AutomationTimeline();
    const id = importCapturedLane(tl, out.result.lane);
    expect(tl.evaluate(id, 2)).toBeCloseTo(5);
  });

  it('dünnt redundante Punkte mit dokumentierter Toleranz aus', () => {
    const line = Array.from({ length: 101 }, (_, i) => ({ timeSec: i / 10, value: i }));
    expect(thinPoints(line, CAPTURE_RDP_TOLERANCE * 100)).toEqual([line[0], line[100]]);
    const ramp = [...line.slice(0, 51), ...Array.from({ length: 50 }, (_, i) => ({ timeSec: 5.1 + i / 10, value: 50 }))];
    const thin = thinPoints(ramp, 0.5);
    expect(thin.map((p) => p.timeSec)).toEqual([0, 5, ramp[100].timeSec]);
    expect(thinPoints([{ timeSec: 0, value: 0 }, { timeSec: 1, value: 0.2 }, { timeSec: 2, value: 0 }], 0.5)).toHaveLength(2);
  });

  it('keine Gerätespeicherung im Capture-Modul', () => {
    const src = readFileSync('src/core/automation/captureAutomation.ts', 'utf8');
    expect(src).not.toMatch(/localStorage|sessionStorage|indexedDB|navigator\.storage|storageSet/);
    const realtime = readFileSync('server/realtime.ts', 'utf8');
    expect(realtime).toContain('captureHolderWrite(sessionRuntime.captureAutomation');
  });
});
