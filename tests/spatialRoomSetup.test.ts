import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ROOM_SETUP, editSpeaker, legacyRoomConversion, migrateRoomSetup, normalizeRoomSetup, planRoomLayout,
  recomputeRoom, resetRoom, setSpeakerLocked, type SpatialRoomSetup,
} from '../src/core/spatial/v2/roomSetup';
import { SPATIAL_CLUB_COUNTS } from '../src/core/spatial/v2/clubPlanner';

const setup = (patch: Partial<SpatialRoomSetup>): SpatialRoomSetup => normalizeRoomSetup({ ...DEFAULT_ROOM_SETUP, ...patch });
const QUOTA = { 12: [3, 0], 16: [3, 4], 24: [5, 4], 32: [7, 4] } as const;

describe('spatialMONK Raumzustand · deterministische Layouts', () => {
  for (const n of SPATIAL_CLUB_COUNTS) for (const [w, d] of [[4, 12], [12, 4]]) {
    it(`${n} Satelliten in ${w}×${d} m`, () => {
      const s = setup({ widthM: w, depthM: d, satellites: n });
      const a = planRoomLayout(s);
      const b = planRoomLayout(s);
      expect(a.speakers).toEqual(b.speakers);
      const sats = a.speakers.filter((x) => x.role === 'satellite');
      expect(sats).toHaveLength(n);
      const [perWall, corners] = QUOTA[n];
      for (const wall of ['front', 'right', 'rear', 'left'])
        expect(sats.filter((x) => x.id.startsWith(wall + '-'))).toHaveLength(perWall);
      expect(sats.filter((x) => x.id.startsWith('corner-'))).toHaveLength(corners);
      expect(sats.every((x) => Math.abs(x.positionM.x) <= w / 2 && Math.abs(x.positionM.y) <= d / 2)).toBe(true);
      // Wände mit gleichmäßigem Abstand auf der jeweiligen Achse.
      const front = sats.filter((x) => x.id.startsWith('front-')).map((x) => x.positionM.x).sort((p, q) => p - q);
      expect(front[1] - front[0]).toBeCloseTo(w / (perWall + 1), 2);
      expect(a.warnings).toEqual([]);
    });
  }

  it('Subs sind getrennt und zählen nicht als Satelliten', () => {
    const a = planRoomLayout(setup({ satellites: 24, subs: 2 }));
    expect(a.speakers.filter((x) => x.role === 'satellite')).toHaveLength(24);
    expect(a.speakers.filter((x) => x.role === 'subwoofer')).toHaveLength(2);
  });
});

describe('L/R-Anker', () => {
  it('feste gemessene Koordinaten verbrauchen zwei Plätze', () => {
    const s = setup({ widthM: 4, depthM: 12, satellites: 16,
      anchors: { enabled: true, left: { x: -1.73, y: 5.81 }, right: { x: 1.64, y: 5.9 } } });
    const a = planRoomLayout(s);
    const sats = a.speakers.filter((x) => x.role === 'satellite');
    expect(sats).toHaveLength(16);
    expect(sats.slice(0, 2).map((x) => [x.id, x.kind, x.positionM])).toEqual([
      ['L', 'anchor', { x: -1.73, y: 5.81 }], ['R', 'anchor', { x: 1.64, y: 5.9 }]]);
    const moved = planRoomLayout(recomputeRoom(editSpeaker(s, 'L', { x: -1.5, y: 5.5 })));
    expect(moved.speakers.find((x) => x.id === 'L')?.positionM).toEqual({ x: -1.5, y: 5.5 });
  });

  it('ungültige Anker werden gemeldet, nicht verschoben', () => {
    const a = planRoomLayout(setup({ anchors: { enabled: true, left: { x: -20, y: 4 }, right: { x: 2, y: 4 } } }));
    expect(a.warnings.map((w) => w.code)).toContain('anchor-invalid');
    expect(a.speakers.filter((x) => x.role === 'satellite')).toHaveLength(16);
  });
});

describe('Korrekturen, Sperre, Neuberechnung', () => {
  it('gesperrte Korrekturen überleben Neuberechnung, freie nicht; Reset verwirft alle', () => {
    let s = setup({ satellites: 12 });
    s = editSpeaker(s, 'front-1', { x: -2.5, y: 3.9 });
    s = setSpeakerLocked(editSpeaker(s, 'rear-2', { x: 0.2, y: -3.8 }), 'rear-2', true);
    const before = planRoomLayout(s);
    expect(before.speakers.find((x) => x.id === 'front-1')?.kind).toBe('edited');
    expect(before.speakers.find((x) => x.id === 'rear-2')?.kind).toBe('locked');
    const again = planRoomLayout(recomputeRoom(s));
    expect(again.speakers.find((x) => x.id === 'front-1')?.kind).toBe('auto');
    expect(again.speakers.find((x) => x.id === 'rear-2')?.positionM).toEqual({ x: 0.2, y: -3.8 });
    expect(planRoomLayout(resetRoom(s)).speakers.every((x) => x.kind === 'auto')).toBe(true);
  });

  it('Mindestabstand und Raumgrenze erzeugen Warnungen statt stiller Verschiebung', () => {
    let s = setup({ satellites: 12, widthM: 4, depthM: 12 });
    const target = planRoomLayout(s).speakers.find((x) => x.id === 'front-2')!.positionM;
    s = editSpeaker(s, 'front-1', { x: target.x + 0.1, y: target.y });
    s = editSpeaker(s, 'rear-1', { x: 0, y: -9 });
    const a = planRoomLayout(s);
    expect(a.speakers.find((x) => x.id === 'front-1')?.positionM).toEqual({ x: target.x + 0.1, y: target.y });
    expect(a.speakers.find((x) => x.id === 'rear-1')?.positionM).toEqual({ x: 0, y: -9 });
    const min = a.warnings.find((w) => w.code === 'min-distance');
    expect(min?.ids.sort()).toEqual(['front-1', 'front-2']);
    expect(a.warnings.some((w) => w.code === 'outside-room' && w.ids[0] === 'rear-1')).toBe(true);
  });

  it('doppelte Gerätezuordnung wird als Konflikt gemeldet', () => {
    const a = planRoomLayout(setup({ satellites: 12, deviceMap: { 'front-1': 0, 'front-2': 0, 'rear-1': 3 } }));
    expect(a.warnings).toEqual([expect.objectContaining({ code: 'device-conflict', ids: ['front-1', 'front-2'] })]);
    expect(a.speakers.find((x) => x.id === 'rear-1')?.outputChannel).toBe(3);
    expect(a.speakers.find((x) => x.id === 'left-1')?.outputChannel).toBeNull();
  });
});

describe('Migration alter Stände', () => {
  it('Club-Setup v3 → Raumzustand inkl. Anker', () => {
    const m = migrateRoomSetup({ club: { widthM: 4, depthM: 12, satellites: 32, subs: 2,
      lockStereo: true, leftX: -1, leftY: 5, rightX: 1, rightY: 5 } });
    expect(m.migratedFrom).toBe('club');
    expect(m.setup).toMatchObject({ format: 'spatialMONK-room', version: 2, widthM: 4, depthM: 12, satellites: 32, subs: 2,
      anchors: { enabled: true, left: { x: -1, y: 5 }, right: { x: 1, y: 5 } } });
  });
  it('quadratischer XY-Stand: 18 → 16, Seite → X und Y, alte Korrekturen verlustfrei aufbewahrt', () => {
    const m = migrateRoomSetup({ xy: { sideM: 6, satellites: 18, subs: 1, speakerOverrides: { 'sat-01': { x: 1, y: 1 } } } });
    expect(m.migratedFrom).toBe('xy');
    expect(m.setup).toMatchObject({ widthM: 6, depthM: 6, satellites: 16, subs: 1, overrides: {} });
    expect(m.preservedOverrides).toBe(1);
    expect(m.setup.importedSpeakers).toEqual([{ id: 'sat-01', origin: 'xy', role: 'satellite',
      positionM: { x: 1, y: 1 }, outputChannel: null, trimDb: 0, delayMs: 0, polarity: 1, locked: false }]);
  });
  it('meldet nur alte Stände, deren Kanalzahl oder Zuordnung sich ändert (AM-07)', () => {
    const xy = { sideM: 6, satellites: 18, subs: 1, speakerOverrides: { 'sat-01': { x: 1, y: 1 } } };
    expect(legacyRoomConversion({ xy })).toEqual({ from: 18, to: 16, subs: 1, kept: 1, square: true });
    expect(legacyRoomConversion({ xy: { ...xy, satellites: 24 } })).toMatchObject({ from: 24, to: 24, square: true });
    expect(legacyRoomConversion({ room: { version: 1, widthM: 5, depthM: 9, satellites: 18 } })).toMatchObject({ from: 18, to: 16, square: false });
    expect(legacyRoomConversion({ club: { widthM: 4, depthM: 12, satellites: 32 } })).toBeNull();
    expect(legacyRoomConversion({ room: migrateRoomSetup({ xy }).setup, xy })).toBeNull();
    expect(legacyRoomConversion({})).toBeNull();
  });
  it('Session-Stand hat Vorrang und ist idempotent', () => {
    const room = setup({ widthM: 5, depthM: 9, satellites: 24 });
    const m = migrateRoomSetup({ room, club: { widthM: 4 } });
    expect(m.migratedFrom).toBe('room');
    expect(migrateRoomSetup({ room: m.setup }).setup).toEqual(m.setup);
  });
  it('ungültige Werte fallen auf Standard', () => {
    expect(normalizeRoomSetup({ widthM: -3, satellites: 7, subs: 5 }))
      .toMatchObject({ widthM: 8, satellites: 16, subs: 0 });
  });
});
