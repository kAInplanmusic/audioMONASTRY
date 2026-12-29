import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ROOM_SETUP, migrateRoomSetup, normalizeRoomSetup, planRoomLayout, withRoomRevision, type SpatialRoomSetup, smallRoomProfile,
} from '../src/core/spatial/v2/roomSetup';
import {
  importSpatialRoomPresetText, migrateSceneV2, migrateSpatialPresetV1, parseSpatialRoomPreset,
  roomToSceneV2, roomToSpatialPresetV1, serializeSpatialRoomPreset, MAX_SPATIAL_PRESET_FILE_CHARS,
} from '../src/core/spatial/v2/roomFormat';
import { createSpatialSceneV2, validateSpatialSceneV2 } from '../src/core/spatial/v2/model';
import { DEFAULT_SPATIAL_SCENE, SPATIAL_SCENE_PRESETS } from '../src/presets';
import { renderSpatialObjectsOffline } from '../src/core/spatial/v2/objectRenderer';

const rich = (): SpatialRoomSetup => normalizeRoomSetup({
  ...DEFAULT_ROOM_SETUP, revision: 7, widthM: 6.5, depthM: 11, satellites: 24, subs: 2,
  anchors: { enabled: true, left: { x: -1.73, y: 5.2 }, right: { x: 1.64, y: 5.3 } },
  overrides: { 'front-1': { x: -2.1, y: 5.5, locked: true } },
  sources: { channel1: { x: 0.1234567, y: -2 }, channel5: { x: 3, y: 1 } },
  deviceMap: { L: 0, R: 1, 'front-1': null }, muted: { 'rear-2': true }, soloId: 'left-1', panLaw: 'vbap2d',
  sourceProps: { channel1: { order: 0, name: 'Kick', gainDb: -3.5 } },
  importedSpeakers: [{ id: 'sat-01', origin: 'xy', role: 'satellite', positionM: { x: 1, y: 1 },
    outputChannel: null, trimDb: 0, delayMs: 0, polarity: 1, locked: true }],
});

const holderTarget = (current: SpatialRoomSetup, holder = true) => ({
  isHolder: vi.fn(() => holder), current: () => current, write: vi.fn(), flush: vi.fn(), confirmConversion: vi.fn(() => true),
});

describe('SP-P1-01 · Live-Format', () => {
  it('hat explizite Formatkennung, Version und Revision', () => {
    const r = normalizeRoomSetup(null);
    expect(r).toMatchObject({ format: 'spatialMONK-room', version: 2, revision: 0 });
  });
  it('Revision steigt bei Änderung, nicht ohne Änderung', () => {
    const a = rich();
    expect(withRoomRevision(a, { ...a }).revision).toBe(7);
    expect(withRoomRevision(a, { ...a, widthM: 7 }).revision).toBe(8);
    expect(withRoomRevision(a, { ...a, sources: { ...a.sources, channel2: { x: 0, y: 1 } } }).revision).toBe(8);
  });
  it('v1-Session-Stand wird gelesen und auf v2 gehoben', () => {
    const m = migrateRoomSetup({ room: { version: 1, widthM: 5, depthM: 9, satellites: 16, subs: 1 } });
    expect(m.migratedFrom).toBe('room');
    expect(m.setup).toMatchObject({ format: 'spatialMONK-room', version: 2, revision: 0, widthM: 5, depthM: 9 });
  });
  it('Prototyp-Schlüssel werden nie übernommen', () => {
    const r = normalizeRoomSetup(JSON.parse('{"sources":{"__proto__":{"x":1,"y":1},"ok":{"x":2,"y":2}}}'));
    expect(Object.keys(r.sources)).toEqual(['ok']);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('SP-P1-01 · Migration ohne Verlust', () => {
  it('alter Quadrat-Stand: speakerOverrides bleiben erhalten (inkl. Sperre)', () => {
    const m = migrateRoomSetup({ xy: { sideM: 6, satellites: 16, subs: 0, speakerOverrides: {
      'sat-01': { x: 1.25, y: -3 }, 'sat-07': { x: -2, y: 2.5, locked: true } } } });
    expect(m.preservedOverrides).toBe(2);
    expect(m.setup.importedSpeakers.map((s) => [s.id, s.positionM, s.locked])).toEqual([
      ['sat-01', { x: 1.25, y: -3 }, false], ['sat-07', { x: -2, y: 2.5 }, true]]);
    // Übersteht Export→Import.
    const back = parseSpatialRoomPreset(serializeSpatialRoomPreset(m.setup));
    expect(back.ok && back.room.importedSpeakers).toEqual(m.setup.importedSpeakers);
  });

  it('spatialMONK-v1-Presets → Live → v1 exakt gleich', () => {
    for (const preset of SPATIAL_SCENE_PRESETS) {
      const room = migrateSpatialPresetV1(preset);
      expect(Object.keys(room.sources)).toHaveLength(preset.sources.length);
      expect(roomToSpatialPresetV1(room)).toEqual(preset);
      const reread = parseSpatialRoomPreset(serializeSpatialRoomPreset(room));
      expect(reread.ok && roomToSpatialPresetV1(reread.room)).toEqual(preset);
    }
    const room = migrateSpatialPresetV1(DEFAULT_SPATIAL_SCENE);
    expect(room.sources.channel1).toEqual({ x: 0, y: 0.8 });
    expect(room.presetGlobal).toEqual(DEFAULT_SPATIAL_SCENE.global);
  });

  it('v1-Datei direkt importierbar', () => {
    const r = parseSpatialRoomPreset(JSON.stringify(DEFAULT_SPATIAL_SCENE));
    expect(r.ok && r.source).toBe('spatialMONK-v1');
  });

  it('SceneV2 (offline) → Live → SceneV2 exakt gleich', () => {
    const scene = createSpatialSceneV2({ widthM: 5, depthM: 7 });
    scene.revision = 12;
    scene.algorithm = 'dbap2d';
    scene.listenerM = { x: 0.2, y: -0.4 };
    scene.speakers[3] = { ...scene.speakers[3], outputChannel: 3, trimDb: -1.5, delayMs: 2.25, polarity: -1 };
    scene.speakers.push({ id: 'sub-1', role: 'subwoofer', positionM: { x: 0, y: -3.5 }, outputChannel: 16,
      trimDb: 0, delayMs: 0, polarity: 1 });
    scene.objects.push(
      { id: 'vox', pluginId: 'voice', channelId: 'channel6', kind: 'mono', positionM: { x: 1, y: 2 },
        gainDb: -6, spread: 0.3, width: 1.5, enabled: true, muted: false, revision: 4 },
      { id: '7', pluginId: 'song', channelId: 'channel2', kind: 'stereo-pair', positionM: { x: -1, y: 0.5 },
        gainDb: 0, spread: 0, width: 2, enabled: false, muted: true, revision: 0 });
    const m = migrateSceneV2(scene);
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    expect(m.room.revision).toBe(12);
    expect(m.room.panLaw).toBe('dbap');
    expect(roomToSceneV2(m.room)).toEqual(scene);
    const reread = parseSpatialRoomPreset(serializeSpatialRoomPreset(m.room));
    expect(reread.ok && roomToSceneV2(reread.room)).toEqual(scene);
    expect(parseSpatialRoomPreset(JSON.stringify(scene)).ok).toBe(true);
  });

  it('Live-Raum speist die Offline-Renderer im selben Format', () => {
    const scene = roomToSceneV2(rich());
    expect(validateSpatialSceneV2(scene)).toEqual([]);
    expect(scene.objects.map((o) => o.id)).toEqual(['channel1', 'channel5']);
    const out = renderSpatialObjectsOffline(scene, [{ objectId: 'channel1', samples: new Float32Array(4).fill(0.5) }], 4);
    expect(out.channels).toHaveLength(scene.speakers.length);
  });
});

describe('SP-P1-01 · Preset-Datei', () => {
  it('Round-Trip Export → Import bitgleich', () => {
    const text = serializeSpatialRoomPreset(rich(), 'Club A');
    const r = parseSpatialRoomPreset(text);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(serializeSpatialRoomPreset(r.room, r.name)).toBe(text);
    expect(r.room).toEqual(rich());
  });

  it('unbekannte Felder werden verworfen und gemeldet', () => {
    const file = JSON.parse(serializeSpatialRoomPreset(rich()));
    file.extra = 1; file.room.evil = '<script>';
    const r = parseSpatialRoomPreset(JSON.stringify(file));
    expect(r.ok && r.ignored).toEqual(['extra', 'room.evil']);
    expect(r.ok && 'evil' in r.room).toBe(false);
  });

  it.each([
    ['kein JSON', '{', 'INVALID_JSON'],
    ['fremdes Format', JSON.stringify({ hello: 1 }), 'INVALID_SCHEMA'],
    ['falsche Formatversion', JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 9, room: {} }), 'UNSUPPORTED_VERSION'],
    ['Breite außerhalb', JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 1,
      room: { ...rich(), widthM: 500 } }), 'INVALID_SCHEMA'],
    ['Koordinate NaN-artig', JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 1,
      room: { ...rich(), sources: { a: { x: '1', y: 0 } } } }), 'INVALID_SCHEMA'],
    ['Koordinate zu groß', JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 1,
      room: { ...rich(), sources: { a: { x: 1e9, y: 0 } } } }), 'INVALID_SCHEMA'],
    ['ungültige ID', JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 1,
      room: { ...rich(), muted: { 'bad id!': true } } }), 'INVALID_SCHEMA'],
    ['Kanal außerhalb', JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 1,
      room: { ...rich(), deviceMap: { L: 999 } } }), 'INVALID_SCHEMA'],
    ['Formatkennung fehlt', JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 1,
      room: { ...rich(), format: undefined } }), 'INVALID_SCHEMA'],
    ['zu groß', ' '.repeat(MAX_SPATIAL_PRESET_FILE_CHARS + 1), 'TOO_LARGE'],
  ])('ungültige Datei abgelehnt: %s', (_n, text, error) => {
    const r = parseSpatialRoomPreset(text);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toBe(error);
  });

  it('ungültige Datei schreibt nichts', () => {
    const t = holderTarget(rich());
    expect(importSpatialRoomPresetText('{"x":1}', t).ok).toBe(false);
    expect(t.write).not.toHaveBeenCalled();
  });

  it('Halter-Import schreibt mit Revision +1 und sendet sofort', () => {
    const current = normalizeRoomSetup({ revision: 3 });
    const t = holderTarget(current);
    const r = importSpatialRoomPresetText(serializeSpatialRoomPreset(rich()), t);
    expect(r.ok).toBe(true);
    expect(t.confirmConversion).not.toHaveBeenCalled();
    expect(t.write).toHaveBeenCalledTimes(1);
    expect(t.write.mock.calls[0][0]).toMatchObject({ revision: 4, widthM: 6.5 });
    expect(t.flush).toHaveBeenCalledTimes(1);
  });

  it('18er-Datei wird nur nach Bestätigung mit neuer Kanalzahl geladen (AM-07)', () => {
    const file = JSON.stringify({ format: 'audiomonastry.spatial-room-preset', formatVersion: 1, room: { ...rich(), satellites: 18 } });
    const no = holderTarget(normalizeRoomSetup({}));
    no.confirmConversion.mockReturnValue(false);
    const refused = importSpatialRoomPresetText(file, no);
    expect(!refused.ok && refused.error).toBe('CANCELLED');
    expect(no.confirmConversion).toHaveBeenCalledWith(18, 16);
    expect(no.write).not.toHaveBeenCalled();
    const yes = holderTarget(normalizeRoomSetup({}));
    expect(importSpatialRoomPresetText(file, yes)).toMatchObject({ ok: true, convertedFrom: 18, room: { satellites: 16 } });
    expect(yes.write).toHaveBeenCalledTimes(1);
  });

  it('Nicht-Halter-Import abgewiesen, nichts geschrieben', () => {
    const t = holderTarget(rich(), false);
    const r = importSpatialRoomPresetText(serializeSpatialRoomPreset(rich()), t);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toBe('NOT_HOLDER');
    expect(t.write).not.toHaveBeenCalled();
    expect(t.flush).not.toHaveBeenCalled();
  });
});

describe('Festes Profil 4 × 4 m · 16 Lautsprecher (SP-P2-04)', () => {
  it('liefert immer denselben Raum; Quellen bleiben im Raum, Geräteprofile erhalten', () => {
    const output = { activeKey: null, profiles: {} };
    const a = smallRoomProfile({ ...DEFAULT_ROOM_SETUP, output, sources: { channel1: { x: 3.5, y: -1 } }, overrides: { 'front-2': { x: 1, y: 1, locked: true } } });
    expect(a).toMatchObject({ widthM: 4, depthM: 4, satellites: 16, overrides: {}, output, sources: { channel1: { x: 2, y: -1 } } });
    const plan = planRoomLayout(a);
    expect(plan.warnings).toEqual([]);
    expect(plan.speakers).toHaveLength(16);
    expect(plan).toEqual(planRoomLayout(smallRoomProfile(a)));
    expect(plan.speakers.every((s) => Math.max(Math.abs(s.positionM.x), Math.abs(s.positionM.y)) <= 2)).toBe(true);
  });
});
