/**
 * TODO J2 · recordMONK: Punch-in/Punch-out, Take-Lanes, Comping.
 */
import { describe, expect, it } from 'vitest';
import {
  addTakeToLane, cutFrames, DEFAULT_TAKE_LANE_STATE, punchFrames, renderComp, sanitizeTakeLaneState, setCompSegment,
  type LaneTake,
} from '../src/core/capture/takeLanes';
import { PluginSettingsStore } from '../src/core/session/pluginSettingsSync';

const take = (id: string, owner = 'u1', inBar = 3, outBar = 5): LaneTake =>
  ({ id, sampleId: `rec-${id}`, owner, created: '2026-12-14T00:00:00.000Z', inBar, outBar });

describe('J2 Punch', () => {
  it('Bereich → Start-/Endframe ab der Eins (120 BPM, 4/4, 48 kHz)', () => {
    // Recorder startet 1 Takt (96000 Frames) vor der Eins von Takt 3.
    const w = punchFrames({ range: { inBar: 3, outBar: 5 }, startFrame: 1000, downbeatFrame: 97000, bpm: 120, timeSignature: '4/4', contextRate: 48000 });
    expect(w).toEqual({ start: 96000, end: 96000 + 2 * 96000 });
  });
  it('rechnet in die Take-Rate um und kennt x/8', () => {
    const w = punchFrames({ range: { inBar: 1, outBar: 2 }, startFrame: 0, downbeatFrame: 48000, bpm: 120, timeSignature: '6/8', contextRate: 48000, takeRate: 96000 });
    expect(w).toEqual({ start: 96000, end: 96000 + 6 * 0.25 * 96000 });
  });
  it('ungültiger Bereich → null; Schnitt füllt fehlendes Ende mit Stille', () => {
    expect(punchFrames({ range: { inBar: 4, outBar: 4 }, startFrame: 0, downbeatFrame: 0, bpm: 120, timeSignature: '4/4', contextRate: 48000 })).toBeNull();
    const [c] = cutFrames([Float32Array.from([1, 2, 3, 4])], 2, 6);
    expect(Array.from(c)).toEqual([3, 4, 0, 0]);
  });
});

describe('J2 Lanes und Comp', () => {
  it('gruppiert Takes je Bereich, nicht destruktiv; nur Halter', () => {
    let s = addTakeToLane(DEFAULT_TAKE_LANE_STATE, take('a'), 'u1', 'u1')!;
    s = addTakeToLane(s, take('b', 'u2'), 'u2', 'u2')!;
    s = addTakeToLane(s, take('c', 'u1', 1, 2), 'u1', 'u1')!;
    expect(s.lanes.map((l) => [l.id, l.takes.map((t) => t.id)])).toEqual([['bars-3-5', ['a', 'b']], ['bars-1-2', ['c']]]);
    expect(addTakeToLane(s, take('d', 'u3'), 'u3', 'u1')).toBeNull();
    expect(setCompSegment(s, 'bars-3-5', 1, 'b', 'u2', 'u1')).toBeNull();
    const ok = setCompSegment(s, 'bars-3-5', 1, 'b', 'u1', 'u1')!;
    expect(ok.lanes[0].comp).toEqual(['a', 'b']);
    expect(setCompSegment(s, 'bars-3-5', 1, 'zzz', 'u1', 'u1')).toBeNull();
  });

  it('renderComp wählt die richtigen Samples und blendet equal-power über', () => {
    const bar = 1000;
    const rate = 48000; // 5 ms = 240 Frames, halb = 120
    const a = [new Float32Array(2 * bar).fill(1)];
    const b = [new Float32Array(2 * bar).fill(-1)];
    const aCopy = a[0].slice();
    const out = renderComp({ comp: ['a', 'b'], takes: new Map([['a', a], ['b', b]]), barFrames: bar, sampleRate: rate, channels: 1 });
    expect(out[0].length).toBe(2 * bar);
    expect(out[0][0]).toBe(1);
    expect(out[0][bar - 121]).toBe(1);
    expect(out[0][bar + 120]).toBe(-1);
    expect(out[0][2 * bar - 1]).toBe(-1);
    // Grenzmitte: cos ≈ sin → Summe ~0; Leistung konstant (gleich-korrelierte Gegenphase hier nur Wertecheck).
    const k = 120; const t = (k + 0.5) / 240;
    expect(out[0][bar]).toBeCloseTo(Math.cos(t * Math.PI / 2) - Math.sin(t * Math.PI / 2), 6);
    const k0 = 0; const t0 = (k0 + 0.5) / 240;
    expect(out[0][bar - 120]).toBeCloseTo(Math.cos(t0 * Math.PI / 2) - Math.sin(t0 * Math.PI / 2), 6);
    expect(Array.from(a[0])).toEqual(Array.from(aCopy)); // Original unverändert
  });

  it('gleicher Take über Grenze: keine Blende; null = Stille', () => {
    const src = [Float32Array.from({ length: 1200 }, (_, i) => i)];
    const out = renderComp({ comp: ['a', 'a', null], takes: new Map([['a', src]]), barFrames: 400, sampleRate: 48000, channels: 1 });
    // Grenze 400 (a→a) ohne Blende; Blende a→null erst ab 800−120.
    for (let i = 0; i < 680; i++) expect(out[0][i]).toBe(i);
    expect(out[0][1199]).toBe(0);
  });

  it('Session-Round-Trip über den Plugin-Settings-Store', () => {
    let s = addTakeToLane(DEFAULT_TAKE_LANE_STATE, take('a'), 'u1', 'u1')!;
    s = addTakeToLane(s, take('b'), 'u1', 'u1')!;
    s = setCompSegment(s, 'bars-3-5', 0, 'b', 'u1', 'u1')!;
    s = { ...s, punch: { enabled: true, inBar: 3, outBar: 5 } };
    const sent: unknown[] = [];
    const store = new PluginSettingsStore({
      isHolder: () => true, send: (_id: string, st: unknown) => { sent.push(st); },
      setTimer: () => 0, clearTimer: () => undefined,
    } as never);
    store.write('record', { takeLanes: s });
    store.flush('record');
    const back = sanitizeTakeLaneState((JSON.parse(JSON.stringify(sent[0])) as { takeLanes: unknown }).takeLanes);
    expect(back).toEqual(s);
    // Fremde/kaputte Einträge fallen weg.
    expect(sanitizeTakeLaneState({ lanes: [{ inBar: 2, outBar: 1 }], punch: { enabled: 'x' } })).toEqual(DEFAULT_TAKE_LANE_STATE);
  });
});
