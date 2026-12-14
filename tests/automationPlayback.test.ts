import { describe, expect, it } from 'vitest';
import { AutomationPlaybackEngine, readPath } from '../src/core/automation/automationPlayback';
import { mergeCapturedLane, setLaneEnabled, AUTOMATION_SECTION } from '../src/core/automation/automationSession';
import { AutomationTimeline } from '../src/core/audio/state/automationTimeline';
import type { SharedClockState } from '../src/core/audio/live/sharedTransportClock';

// 120 BPM → 125 ms je 16tel. Lane: 0 s → 0, 1 s → 1 (linear), Start bei Step 16.
function laneSettings(): Record<string, unknown> {
  const t = new AutomationTimeline();
  const id = t.createLane('eq', 'filter.cutoff', { min: 0, max: 1, defaultValue: 0 });
  t.addPoints(id, [{ timeSec: 0, value: 0 }, { timeSec: 1, value: 1 }]);
  const base = { filter: { cutoff: 0.5 } };
  return { ...base, [AUTOMATION_SECTION]: mergeCapturedLane(base, t.getLane(id)!, 16) };
}

function setup(opts: { writer?: boolean; playing?: boolean } = {}) {
  const store = new Map<string, Record<string, unknown>>([['eq', laneSettings()]]);
  const clock: SharedClockState = { playing: opts.playing ?? true, bpm: 120, anchorServerMs: 0, anchorStep: 0, stepCount: 16, epoch: 1 };
  const state = { serverMs: 0, writer: opts.writer ?? true, clock };
  const local: number[] = [];
  const sent: number[] = [];
  const engine = new AutomationPlaybackEngine({
    readClock: () => state.clock,
    serverNowMs: () => state.serverMs,
    pluginIds: () => [...store.keys()],
    readSettings: (id) => store.get(id) ?? null,
    isWriter: () => state.writer,
    applyLocal: (id, s) => { store.set(id, s); local.push(readPath(s, 'filter.cutoff')!); },
    send: (_id, s) => { sent.push(readPath(s, 'filter.cutoff')!); },
  }, { smoothingMs: 0, sendIntervalMs: 100 });
  return { engine, store, state, local, sent };
}

describe('Automations-Wiedergabe', () => {
  it('wendet den Lane-Wert an der Transportposition an', () => {
    const s = setup();
    s.state.serverMs = 2000 + 250; // Step 18 → Lane-Zeit 0,25 s
    s.engine.tick(0);
    expect(readPath(s.store.get('eq'), 'filter.cutoff')).toBeCloseTo(0.25, 5);
    s.state.serverMs = 2000 + 750; // Step 22 → 0,75 s
    s.engine.tick(20);
    expect(readPath(s.store.get('eq'), 'filter.cutoff')).toBeCloseTo(0.75, 5);
    expect(s.sent).toHaveLength(1); expect(s.sent[0]).toBeCloseTo(0.25, 5);
  });

  it('schreibt nicht ohne Halter/Delegation', () => {
    const s = setup({ writer: false });
    s.state.serverMs = 2750;
    s.engine.tick(0);
    expect(s.local).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it('schreibt nicht bei gestopptem Transport', () => {
    const s = setup({ playing: false });
    s.state.serverMs = 2750;
    for (let i = 0; i < 10; i += 1) s.engine.tick(i * 20);
    expect(s.local).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it('Touch: Halterbewegung übersteuert bis zum nächsten Transportstart', () => {
    const s = setup();
    s.state.serverMs = 2500; s.engine.tick(0);
    const cur = s.store.get('eq')!;
    s.store.set('eq', { ...cur, filter: { cutoff: 0.1 } }); // manuell
    s.state.serverMs = 2750; s.engine.tick(20);
    expect(readPath(s.store.get('eq'), 'filter.cutoff')).toBe(0.1);
    s.state.clock = { ...s.state.clock, playing: false }; s.engine.tick(40);
    s.state.clock = { ...s.state.clock, playing: true, epoch: 2 }; s.engine.tick(60);
    expect(readPath(s.store.get('eq'), 'filter.cutoff')).toBeCloseTo(0.75, 5);
  });

  it('Lane aus → keine Schreibvorgänge', () => {
    const s = setup();
    const cur = s.store.get('eq')!;
    const laneId = AutomationTimeline.laneId('eq', 'filter.cutoff');
    s.store.set('eq', { ...cur, [AUTOMATION_SECTION]: setLaneEnabled(cur, laneId, false) });
    s.state.serverMs = 2750; s.engine.tick(0);
    expect(s.local).toEqual([]);
  });

  it('Senderate begrenzt (100 ms) trotz 50-Hz-Takt', () => {
    const s = setup();
    for (let i = 0; i < 50; i += 1) { s.state.serverMs = 2000 + i * 20; s.engine.tick(i * 20); }
    expect(s.local.length).toBeGreaterThan(40);
    expect(s.sent.length).toBeLessThanOrEqual(10);
    expect(s.sent.length).toBeGreaterThanOrEqual(9);
  });
});
