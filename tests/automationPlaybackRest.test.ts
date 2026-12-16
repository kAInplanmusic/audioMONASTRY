import { describe, expect, it } from 'vitest';
import { AutomationPlaybackEngine, readPath } from '../src/core/automation/automationPlayback';
import {
  AUTOMATION_SECTION, automatedParameterPaths, laneTimeAt, mergeCapturedLane, migrateAutomation, playbackMeta, setLaneEnabled,
} from '../src/core/automation/automationSession';
import {
  ParameterCaptureStore, captureHolderWrite, commitCapturedAutomation, sanitizeAutomatedValues,
} from '../src/core/automation/captureAutomation';
import { AutomationReceiveRamp } from '../src/core/automation/receiveSmoothing';
import { PluginSettingsStore } from '../src/core/session/pluginSettingsSync';
import { AutomationTimeline } from '../src/core/audio/state/automationTimeline';
import type { SharedClockState } from '../src/core/audio/live/sharedTransportClock';

const clock120: SharedClockState = { playing: true, bpm: 120, anchorServerMs: 0, anchorStep: 0, stepCount: 16, epoch: 1 };
const STEP_MS = 125;

function laneOf(points: Array<[number, number]>, length: number) {
  const t = new AutomationTimeline();
  const id = t.createLane('eq', 'filter.cutoff', { min: 0, max: 1, defaultValue: 0 });
  t.addPoints(id, points.map(([timeSec, value]) => ({ timeSec, value })));
  t.setLength(id, length);
  return t.getLane(id)!;
}

function engineFor(settings: Record<string, unknown>, bpm: number) {
  const store = new Map([['eq', settings]]);
  const state = { serverMs: 0, clock: { ...clock120, bpm } };
  const automatedSeen: Array<Record<string, number>> = [];
  const engine = new AutomationPlaybackEngine({
    readClock: () => state.clock, serverNowMs: () => state.serverMs, pluginIds: () => ['eq'],
    readSettings: (id) => store.get(id) ?? null, isWriter: () => true,
    applyLocal: (id, s, automated) => { store.set(id, s); automatedSeen.push(automated); },
    send: () => {},
  }, { smoothingMs: 0 });
  return { engine, store, state, automatedSeen };
}

describe('J4-Rest 1: Wiedergabe-Schreibvorgänge nicht erfassen', () => {
  it('Capture-Ring ignoriert Blätter mit genau dem Wiedergabe-Wert, erfasst echte Bewegungen', () => {
    const store = new ParameterCaptureStore();
    const n = captureHolderWrite(store, {
      pluginId: 'eq', userId: 'u1', lockOwner: 'u1', delegated: false, serverMs: 16 * STEP_MS, clock: clock120,
      before: { filter: { cutoff: 0.1 }, gain: 0 }, after: { filter: { cutoff: 0.4 }, gain: 3 },
      automated: { 'filter.cutoff': 0.4 },
    });
    expect(n).toBe(1);
    expect(store.moves('eq', 16 * STEP_MS).map((m) => m.path)).toEqual(['gain']);
    // Halter übersteuert (anderer Wert als die Wiedergabe) → erfasst.
    captureHolderWrite(store, {
      pluginId: 'eq', userId: 'u1', lockOwner: 'u1', delegated: false, serverMs: 17 * STEP_MS, clock: clock120,
      before: { filter: { cutoff: 0.4 } }, after: { filter: { cutoff: 0.9 } }, automated: { 'filter.cutoff': 0.4 },
    });
    expect(store.moves('eq', 17 * STEP_MS).map((m) => m.value)).toEqual([3, 0.9]);
  });

  it('Feedback-frei: erneutes Übernehmen nach Wiedergabe enthält keine Wiedergabe-Werte', () => {
    const store = new ParameterCaptureStore();
    for (let i = 0; i < 8; i += 1) {
      captureHolderWrite(store, { pluginId: 'eq', userId: 'u1', lockOwner: 'u1', delegated: false, serverMs: (16 + i) * STEP_MS, clock: clock120,
        before: { g: i }, after: { g: i + 1 }, automated: { g: i + 1 } });
    }
    const out = commitCapturedAutomation(store, { userId: 'u1', lockOwner: 'u1', nowMs: 30 * STEP_MS,
      request: { pluginId: 'eq', path: 'g', fromStep: 16, toStep: 32, bpm: 120 } });
    expect(out).toEqual({ ok: false, reason: 'empty' });
  });

  it('Flag gibt keine Berechtigung: Nicht-Halter bleibt ausgeschlossen', () => {
    const store = new ParameterCaptureStore();
    expect(captureHolderWrite(store, { pluginId: 'eq', userId: 'u2', lockOwner: 'u1', delegated: false, serverMs: 0, clock: clock120,
      before: { g: 0 }, after: { g: 1 }, automated: {} })).toBe(0);
  });

  it('sanitizeAutomatedValues begrenzt und filtert', () => {
    expect(sanitizeAutomatedValues(null)).toBeNull();
    expect(sanitizeAutomatedValues([1])).toBeNull();
    expect(sanitizeAutomatedValues({ a: 1, b: 'x', c: Number.NaN, ['p'.repeat(201)]: 2 })).toEqual({ a: 1 });
    const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(sanitizeAutomatedValues(many)!)).toHaveLength(64);
  });

  it('Wiedergabe meldet gesetzte Werte; Store sendet sie mit (gesammelt bis zum Senden)', () => {
    const settings = { filter: { cutoff: 0.5 }, [AUTOMATION_SECTION]: mergeCapturedLane({}, laneOf([[0, 0], [16, 1]], 16), 0, { timeBase: 'step' }) };
    const e = engineFor(settings, 120);
    e.state.serverMs = 4 * STEP_MS; e.engine.tick(0);
    expect(e.automatedSeen[0]['filter.cutoff']).toBeCloseTo(0.25, 6);

    const sent: unknown[][] = [];
    const s = new PluginSettingsStore({ send: (...args) => sent.push(args), isHolder: () => true, setTimer: () => 0, clearTimer: () => {} });
    s.write('eq', { g: 1 }, undefined, { automated: { g: 1 } });
    s.write('eq', { g: 2, h: 5 }, undefined, { automated: { g: 2 } });
    s.flush('eq');
    expect(sent).toEqual([['eq', { g: 2, h: 5 }, undefined, { g: 2 }, 0]]);
    s.write('eq', { g: 3 });
    s.flush('eq');
    expect(sent[1]).toEqual(['eq', { g: 3 }, undefined, undefined, 0]);
  });
});

describe('J4-Rest 2: Lane-Zeit musikalisch', () => {
  it('Step-Lane: gleicher Wert an derselben Rasterposition bei 120 und 90 BPM', () => {
    const settings = { filter: { cutoff: 0.5 }, [AUTOMATION_SECTION]: mergeCapturedLane({}, laneOf([[0, 0], [16, 1]], 16), 16, { timeBase: 'step' }) };
    for (const bpm of [120, 90, 174]) {
      const e = engineFor(structuredClone(settings), bpm);
      const msStep = 60_000 / bpm / 4;
      e.state.serverMs = (16 + 8) * msStep; // Step 24 → halbe Lane
      e.engine.tick(0);
      expect(readPath(e.store.get('eq'), 'filter.cutoff')).toBeCloseTo(0.5, 6);
    }
  });

  it('Alt-Lane in Sekunden mit gespeichertem BPM wird musikalisch ausgewertet und migriert', () => {
    // 1 s bei 120 BPM = 8 16tel.
    const section = mergeCapturedLane({}, laneOf([[0, 0], [1, 1]], 1), 0, { bpm: 120 });
    const settings = { filter: { cutoff: 0.5 }, [AUTOMATION_SECTION]: section };
    const meta = Object.values(playbackMeta(settings))[0];
    expect(meta).toMatchObject({ bpm: 120 });
    expect(laneTimeAt(meta, 4, 60)).toBeCloseTo(0.5, 9); // Tempo der Uhr egal
    const e = engineFor(structuredClone(settings), 60);
    e.state.serverMs = 4 * 250; // Step 4 bei 60 BPM
    e.engine.tick(0);
    expect(readPath(e.store.get('eq'), 'filter.cutoff')).toBeCloseTo(0.5, 6);
    const migrated = migrateAutomation(settings);
    const lane = migrated.timeline.listLanes()[0];
    expect(lane.points.map((p) => p.timeSec)).toEqual([0, 8]);
    expect(lane.lengthSec).toBe(8);
    expect(migrated.meta[lane.id]).toEqual({ enabled: true, startStep: 0, timeBase: 'step' });
    const toggled = setLaneEnabled(settings, lane.id, false)!;
    expect(toggled.playback[lane.id]).toEqual({ enabled: false, startStep: 0, timeBase: 'step' });
  });

  it('Alt-Lane ohne BPM: bisheriges Verhalten (aktuelles Tempo)', () => {
    const meta = { enabled: true, startStep: 0 };
    expect(laneTimeAt(meta, 8, 120)).toBeCloseTo(1, 9);
    expect(laneTimeAt(meta, 8, 60)).toBeCloseTo(2, 9);
    const settings = { [AUTOMATION_SECTION]: mergeCapturedLane({}, laneOf([[0, 0], [1, 1]], 1), 0) };
    const lane = migrateAutomation(settings).timeline.listLanes()[0];
    expect(lane.points.map((p) => p.timeSec)).toEqual([0, 1]);
  });
});

describe('J4-Rest 4: Empfänger-Glättung', () => {
  const withLane = (v: number, extra: Record<string, unknown> = {}) => ({
    filter: { cutoff: v }, index: extra.index ?? 1,
    [AUTOMATION_SECTION]: mergeCapturedLane({}, laneOf([[0, 0], [16, 1]], 16), 0, { timeBase: 'step' }),
  });

  it('rampt nur Pfade aktiver Lanes linear über die Rampendauer', () => {
    const r = new AutomationReceiveRamp(100);
    const first = r.start(withLane(0), withLane(1, { index: 5 }), 0);
    expect(readPath(first, 'filter.cutoff')).toBe(0);
    expect(first.index).toBe(5); // diskreter Wert sofort
    expect(readPath(r.frameAt(50), 'filter.cutoff')).toBeCloseTo(0.5, 9);
    expect(readPath(r.frameAt(100), 'filter.cutoff')).toBe(1);
    expect(r.active).toBe(false);
    expect(r.frameAt(120)).toBeNull();
  });

  it('neues Ziel während der Rampe startet am Zwischenwert', () => {
    const r = new AutomationReceiveRamp(100);
    r.start(withLane(0), withLane(1), 0);
    r.frameAt(50);
    const f = r.start(withLane(0), withLane(0), 50);
    expect(readPath(f, 'filter.cutoff')).toBeCloseTo(0.5, 9);
    expect(readPath(r.frameAt(100), 'filter.cutoff')).toBeCloseTo(0.25, 9);
  });

  it('ohne Vorstand, abgeschaltete Lane oder ohne Änderung: direkt das Ziel', () => {
    const r = new AutomationReceiveRamp(100);
    expect(readPath(r.start(null, withLane(1), 0), 'filter.cutoff')).toBe(1);
    expect(r.active).toBe(false);
    const off = withLane(1);
    const laneId = Object.keys((off[AUTOMATION_SECTION] as { playback: object }).playback)[0];
    const disabled = { ...off, [AUTOMATION_SECTION]: setLaneEnabled(off, laneId, false) };
    expect(automatedParameterPaths(disabled)).toEqual([]);
    expect(readPath(r.start(withLane(0), disabled, 0), 'filter.cutoff')).toBe(1);
    expect(r.active).toBe(false);
  });
});
