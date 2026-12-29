/**
 * TODO J2 · recordMONK: Punch-in/Punch-out, Take-Lanes, Comping.
 */
import { describe, expect, it } from 'vitest';
import {
  addTakeToLane, compSegments, cutFrames, DEFAULT_TAKE_LANE_STATE, laneGrid, laneTempoOf, punchContextFrames, renderComp, renderCompChunks, sanitizeTakeLaneState, setCompSegment,
  type LaneTake,
} from '../src/core/capture/takeLanes';
import { PluginSettingsStore } from '../src/core/session/pluginSettingsSync';

const take = (id: string, owner = 'u1', inBar = 3, outBar = 5): LaneTake =>
  ({ id, sampleId: `rec-${id}`, owner, created: '2026-12-14T00:00:00.000Z', inBar, outBar });

describe('J2 Punch (absolute Transport-Taktposition)', () => {
  it('Takt 3–5 ab Takt-1-Anker, unabhängig vom Vorzähler (120 BPM, 4/4, 48 kHz)', () => {
    const w = punchContextFrames({ range: { inBar: 3, outBar: 5 }, transportStartFrame: 1000, bpm: 120, timeSignature: '4/4', sampleRate: 48000 });
    expect(w).toEqual({ inFrame: 1000 + 2 * 96000, outFrame: 1000 + 4 * 96000 });
  });
  it('folgt der Tempo-Map (Takt 3 in 3/4 bei 60 BPM)', () => {
    const map = [{ bar: 3, bpm: 60, timeSig: '3/4' as const }];
    const w = punchContextFrames({ range: { inBar: 2, outBar: 5 }, transportStartFrame: 0, bpm: 120, timeSignature: '4/4', tempoMap: map, sampleRate: 1000 })!;
    // Takt 1–2: je 2 s; ab Takt 3: 3 s je Takt.
    expect(w).toEqual({ inFrame: 2000, outFrame: 4000 + 2 * 3000 });
    const range = { inBar: 2, outBar: 5 };
    const tempo = laneTempoOf(range, 120, '4/4', map);
    expect(tempo).toEqual([{ bar: 2, bpm: 120, timeSig: '4/4' }, { bar: 3, bpm: 60, timeSig: '3/4' }]);
    expect(laneGrid(range, tempo)).toEqual({ bounds: [0, 2, 5, 8], beats: [4, 3, 3] });
    // Beginnt der Bereich nach dem Wechsel, gilt schon dessen Tempo.
    expect(laneTempoOf({ inBar: 4, outBar: 5 }, 120, '4/4', map)).toEqual([{ bar: 4, bpm: 60, timeSig: '3/4' }]);
  });
  it('ungültiger Bereich → null; Schnitt füllt fehlendes Ende mit Stille', () => {
    expect(punchContextFrames({ range: { inBar: 4, outBar: 4 }, transportStartFrame: 0, bpm: 120, timeSignature: '4/4', sampleRate: 48000 })).toBeNull();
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

  it('das Tempo der Aufnahme bleibt an der Lane; anderes Tempo ergibt eine eigene Lane', () => {
    const range = { inBar: 3, outBar: 5 };
    const slow = laneTempoOf(range, 90, '4/4');
    const fast = laneTempoOf(range, 180, '4/4');
    let s = addTakeToLane(DEFAULT_TAKE_LANE_STATE, take('a'), 'u1', 'u1', slow)!;
    s = addTakeToLane(s, take('b'), 'u1', 'u1', slow)!;
    s = addTakeToLane(s, take('c'), 'u1', 'u1', fast)!;
    expect(s.lanes.map((l) => l.takes.map((t) => t.id))).toEqual([['a', 'b'], ['c']]);
    expect(sanitizeTakeLaneState(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(laneGrid(s.lanes[0], s.lanes[0].tempo!).bounds[1]).toBeCloseTo(8 / 3, 9);
    // Kaputtes Tempo fällt weg, die Takes bleiben.
    const bad = sanitizeTakeLaneState({ lanes: [{ ...s.lanes[0], tempo: [{ bar: 9, bpm: 90, timeSig: '4/4' }] }] });
    expect(bad.lanes[0]).toMatchObject({ id: 'bars-3-5', takes: [{ id: 'a' }, { id: 'b' }] });
    expect(bad.lanes[0].tempo).toBeUndefined();
  });

  it('Comp je Schlag: teilt den Takt, fällt bei gleicher Wahl zurück, klingt an der richtigen Stelle', () => {
    let s = addTakeToLane(DEFAULT_TAKE_LANE_STATE, take('a'), 'u1', 'u1')!;
    s = addTakeToLane(s, take('b'), 'u1', 'u1')!;
    const id = s.lanes[0].id;
    const split = setCompSegment(s, id, 0, 'b', 'u1', 'u1', { index: 2, count: 4 })!;
    expect(split.lanes[0].comp).toEqual([['a', 'a', 'b', 'a'], 'a']);
    expect(sanitizeTakeLaneState(JSON.parse(JSON.stringify(split)))).toEqual(split);
    expect(setCompSegment(split, id, 0, 'a', 'u1', 'u1', { index: 2, count: 4 })!.lanes[0].comp).toEqual(['a', 'a']);
    expect(setCompSegment(split, id, 0, null, 'u1', 'u1')!.lanes[0].comp).toEqual([null, 'a']);
    expect(setCompSegment(s, id, 0, 'b', 'u1', 'u1', { index: 4, count: 4 })).toBeNull();
    const { comp, barBounds } = compSegments(split.lanes[0], [0, 0.4, 0.8], 1000);
    expect(barBounds).toEqual([0, 100, 200, 300, 400, 800]);
    const [out] = renderComp({ comp, barBounds, barFrames: 1, sampleRate: 1000, channels: 1, crossfadeMs: 0,
      takes: new Map([['a', [new Float32Array(800).fill(1)]], ['b', [new Float32Array(800).fill(2)]]]) });
    expect([out[199], out[200], out[299], out[300], out[799]]).toEqual([1, 2, 2, 1, 1]);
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

describe('J2 Comp stückweise', () => {
  it('Generator liefert dasselbe wie renderComp, gibt mehrfach ab und kennt Taktgrenzen aus der Map', () => {
    const a = Float32Array.from({ length: 900 }, (_, i) => Math.sin(i));
    const b = Float32Array.from({ length: 900 }, (_, i) => Math.cos(i));
    const takes = new Map([['a', [a]], ['b', [b]]]);
    const opts = { comp: ['a', 'b', 'a'], takes, barFrames: 0, barBounds: [0, 200, 500, 900], sampleRate: 1000, channels: 1, crossfadeMs: 10 };
    const gen = renderCompChunks(opts, 100);
    let yields = 0;
    let r = gen.next();
    while (!r.done) { yields++; r = gen.next(); }
    expect(yields).toBeGreaterThan(2);
    const ref = renderComp(opts);
    expect(Array.from(r.value[0])).toEqual(Array.from(ref[0]));
    expect(r.value[0].length).toBe(900);
    expect(r.value[0][300]).toBe(b[300]);
    expect(r.value[0][100]).toBe(a[100]);
  });
});
