/**
 * spatialMONK · versioniertes Raum-/Szenenformat (SP-P1-01)
 * =========================================================
 * Einziges Live-Format ist `SpatialRoomSetup` (`format: 'spatialMONK-room'`,
 * `version: 2`, `revision`) im Session-Abschnitt `room` des spatial-Plugins.
 * Diese Datei ist rein (kein Browser, kein Socket, kein Speicher):
 *
 *  - verlustfreie Migration aus `spatialMONK-v1`-Presets und dem SceneV2-
 *    Offline-Format in das Live-Format (alter Club-/Quadrat-Stand: roomSetup.ts);
 *  - Projektionen zurück (`roomToSceneV2` für die Offline-Renderer,
 *    `roomToSpatialPresetV1`), damit es nur eine Quelle gibt;
 *  - Preset-Datei (Export/Import per Nutzeraktion, AGENTS.md §2.2): streng
 *    validiert, unbekannte Felder werden verworfen und gemeldet, Import nur
 *    für Halter/Delegation, Schreiben über den Plugin-Settings-Pfad.
 */
import {
  ROOM_MAX_M, ROOM_MIN_M, ROOM_SETUP_FORMAT, ROOM_SETUP_READABLE_VERSIONS, isRoomId, normalizeRoomSetup,
  normalizeSatelliteCount, planRoomLayout, withRoomRevision,
  type SpatialImportedSpeaker, type SpatialRoomSetup, type SpatialSourceProps,
} from './roomSetup';
import { normalizeOutputDevices } from './deviceProfile';
import { validateSpatialSceneV2, type SpatialSceneV2, type SpatialSpeakerV2 } from './model';
import { SPATIAL_PAN_LAWS, type SpatialPanLaw } from './panLaw';
import { migrateLegacySpatialPreset, type SpatialSceneState } from '../../../types';

const SPATIAL_ROOM_PRESET_FORMAT = 'audiomonastry.spatial-room-preset';
const SPATIAL_ROOM_PRESET_VERSION = 1;
const PAN_LAW_OF_SCENE: Record<SpatialSceneV2['algorithm'], SpatialPanLaw> = { vbap2d: 'vbap2d', dbap2d: 'dbap', hoa2d: 'hoa2d' };
/** Obergrenze der Datei vor dem JSON-Parse. */
export const MAX_SPATIAL_PRESET_FILE_CHARS = 256 * 1024;
/** Höchstzahl Einträge je Tabelle (Quellen, Korrekturen, Geräte …). */
const MAX_ROOM_ENTRIES = 256;
/** Betragsgrenze jeder Koordinate in Metern. */
const MAX_ROOM_COORD_M = 1000;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const coordOk = (v: unknown) => isObj(v) && finite(v.x) && finite(v.y) &&
  Math.abs(v.x) <= MAX_ROOM_COORD_M && Math.abs(v.y) <= MAX_ROOM_COORD_M;

// --------------------------------------------------------------------------- //
// spatialMONK-v1-Presets ⇄ Live-Format
// --------------------------------------------------------------------------- //

const polarToM = (az: number, dist: number) => {
  const a = az * Math.PI / 180;
  return { x: Math.sin(a) * dist, y: Math.cos(a) * dist };
};

/** `spatialMONK-v1`-Preset → Live-Raum (Positionen in Metern, Polarangaben aufbewahrt). */
export function migrateSpatialPresetV1(preset: unknown, base: SpatialRoomSetup = normalizeRoomSetup(null)): SpatialRoomSetup {
  const v1 = migrateLegacySpatialPreset(preset);
  // `track` geht in migrateLegacySpatialPreset verloren → aus der Rohliste lesen (gleiche Reihenfolge).
  const rawList: unknown[] = isObj(preset) ? (Array.isArray(preset.sources) ? preset.sources
    : Array.isArray(preset.nodes) ? preset.nodes : []) : [];
  const sources: Record<string, { x: number; y: number }> = {};
  const sourceProps: Record<string, SpatialSourceProps> = {};
  v1.sources.forEach((s, order) => {
    const rawTrack = isObj(rawList[order]) ? (rawList[order] as Record<string, unknown>).track : undefined;
    const track = typeof rawTrack === 'string' ? rawTrack.slice(0, 64) : undefined;
    let id = track && isRoomId(track) && !sources[track] ? track : `v1-${s.id}`;
    while (sources[id]) id += '_';
    sources[id] = polarToM(s.az, s.dist);
    sourceProps[id] = {
      order, name: s.name, muted: s.muted,
      ...(typeof s.color === 'string' ? { color: s.color } : {}),
      ...(track ? { track } : {}),
      legacyPolar: { id: s.id, az: s.az, el: s.el, dist: s.dist, gain: s.gain },
    };
  });
  return normalizeRoomSetup({
    ...base, sources, sourceProps,
    // `quality: 'low'` geht in migrateLegacySpatialPreset verloren → Rohwert bevorzugen.
    presetGlobal: { ...v1.global, quality: rawQuality(preset) ?? v1.global.quality },
    revision: base.revision,
  });
}

const rawQuality = (p: unknown): string | undefined => {
  const q = isObj(p) && isObj(p.global) ? p.global.quality : undefined;
  return q === 'low' || q === 'medium' || q === 'high' ? q : undefined;
};

const orderedSourceIds = (room: SpatialRoomSetup) =>
  Object.keys(room.sources).map((id, i) => ({ id, i, o: room.sourceProps[id]?.order ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.o - b.o || a.i - b.i).map((e) => e.id);

/** Live-Raum → `spatialMONK-v1`-Preset (unveränderte Quellen exakt mit ihren Polarwerten). */
export function roomToSpatialPresetV1(room: SpatialRoomSetup): SpatialSceneState {
  const g = room.presetGlobal;
  return {
    version: 'spatialMONK-v1',
    global: {
      quality: (g?.quality ?? 'medium') as SpatialSceneState['global']['quality'],
      listenerRot: g?.listenerRot ?? 0, masterGain: g?.masterGain ?? 1, hrtf: g?.hrtf ?? 'default',
      layout: g?.layout ?? '10.0',
    },
    sources: orderedSourceIds(room).map((id, i) => {
      const p = room.sources[id];
      const props = room.sourceProps[id] ?? {};
      const lp = props.legacyPolar;
      const exact = lp && (() => { const q = polarToM(lp.az, lp.dist); return q.x === p.x && q.y === p.y; })();
      const az = exact ? lp.az : Math.atan2(p.x, p.y) * 180 / Math.PI;
      const dist = exact ? lp.dist : Math.hypot(p.x, p.y);
      return {
        id: lp?.id ?? i + 1, name: props.name ?? id, az, el: exact ? lp.el : 0, dist,
        gain: lp?.gain ?? (props.gainDb !== undefined ? 10 ** (props.gainDb / 20) : 1),
        muted: props.muted ?? false, color: props.color,
        ...(props.track ? { track: props.track as SpatialSceneState['sources'][number]['track'] } : {}),
      };
    }),
  };
}

// --------------------------------------------------------------------------- //
// SceneV2 (Offline) ⇄ Live-Format
// --------------------------------------------------------------------------- //

export type SceneMigrationResult = { ok: true; room: SpatialRoomSetup } | { ok: false; errors: string[] };

/** SceneV2 → Live-Raum. Ungültige Szenen werden abgelehnt, nichts wird geklemmt. */
export function migrateSceneV2(scene: unknown): SceneMigrationResult {
  const errors = validateSpatialSceneV2(scene as SpatialSceneV2);
  if (errors.length) return { ok: false, errors };
  const s = scene as SpatialSceneV2;
  if (s.room.widthM < ROOM_MIN_M || s.room.widthM > ROOM_MAX_M || s.room.depthM < ROOM_MIN_M || s.room.depthM > ROOM_MAX_M)
    return { ok: false, errors: [`Raummaße außerhalb ${ROOM_MIN_M}–${ROOM_MAX_M} m`] };
  const bad = [...s.objects.map((o) => o.id), ...s.speakers.map((p) => p.id)].filter((id) => !isRoomId(id));
  if (bad.length) return { ok: false, errors: bad.map((id) => 'Ungültige ID: ' + id) };
  if (s.objects.length > MAX_ROOM_ENTRIES || s.speakers.length > MAX_ROOM_ENTRIES)
    return { ok: false, errors: ['Zu viele Objekte oder Lautsprecher'] };
  if (![...s.objects.map((o) => o.positionM), ...s.speakers.map((p) => p.positionM), s.listenerM].every(coordOk))
    return { ok: false, errors: [`Koordinate außerhalb ±${MAX_ROOM_COORD_M} m`] };
  if (s.speakers.some((p) => p.outputChannel !== null && p.outputChannel >= 256))
    return { ok: false, errors: ['Ausgangskanal außerhalb 0–255'] };
  const sources: Record<string, { x: number; y: number }> = {};
  const sourceProps: Record<string, SpatialSourceProps> = {};
  s.objects.forEach((o, order) => {
    sources[o.id] = { ...o.positionM };
    sourceProps[o.id] = { order, kind: o.kind, pluginId: o.pluginId, channelId: o.channelId, gainDb: o.gainDb,
      spread: o.spread, width: o.width, enabled: o.enabled, muted: o.muted, revision: o.revision };
  });
  const importedSpeakers: SpatialImportedSpeaker[] = s.speakers.map((p) => ({
    id: p.id, origin: 'scene-v2', role: p.role, positionM: { ...p.positionM }, outputChannel: p.outputChannel,
    trimDb: p.trimDb, delayMs: p.delayMs, polarity: p.polarity, locked: true,
  }));
  const sats = s.speakers.filter((p) => p.role === 'satellite').length;
  const subs = s.speakers.filter((p) => p.role === 'subwoofer').length;
  return { ok: true, room: normalizeRoomSetup({
    revision: s.revision, widthM: s.room.widthM, depthM: s.room.depthM,
    satellites: normalizeSatelliteCount(sats), subs: subs <= 2 ? subs : 2,
    panLaw: PAN_LAW_OF_SCENE[s.algorithm],
    listenerM: { ...s.listenerM }, sources, sourceProps, importedSpeakers, sceneAlgorithm: s.algorithm,
  }) };
}

/**
 * Live-Raum → SceneV2 für die Offline-Renderer (`objectRenderer`,
 * `physicalRouting`). Abgeleitet, nie gespeichert. Aus SceneV2 übernommene
 * Lautsprecher bleiben exakt; sonst liefert der Wandplan die Lautsprecher.
 */
export function roomToSceneV2(room: SpatialRoomSetup): SpatialSceneV2 {
  const objects = orderedSourceIds(room).map((id) => {
    const p = room.sourceProps[id] ?? {};
    const gainDb = p.gainDb ?? (p.legacyPolar ? 20 * Math.log10(Math.max(1e-6, p.legacyPolar.gain)) : 0);
    return {
      id, pluginId: p.pluginId ?? 'spatial', channelId: p.channelId ?? id, kind: p.kind ?? 'mono',
      positionM: { ...room.sources[id] }, gainDb, spread: p.spread ?? 0, width: p.width ?? 1,
      enabled: p.enabled ?? true, muted: p.muted ?? false, revision: p.revision ?? 0,
    };
  });
  const imported = room.importedSpeakers.filter((s) => s.origin === 'scene-v2');
  const speakers: SpatialSpeakerV2[] = imported.length
    ? imported.map((s) => ({ id: s.id, role: s.role, positionM: { ...s.positionM }, outputChannel: s.outputChannel,
      trimDb: s.trimDb, delayMs: s.delayMs, polarity: s.polarity }))
    : planRoomLayout(room).speakers.map((s) => ({ id: s.id, role: s.role, positionM: { ...s.positionM },
      outputChannel: s.outputChannel, trimDb: 0, delayMs: 0, polarity: 1 as const }));
  return {
    schemaVersion: 2, revision: room.revision,
    room: { widthM: room.widthM, depthM: room.depthM }, listenerM: { ...room.listenerM },
    objects, speakers,
    algorithm: room.sceneAlgorithm ?? 'vbap2d',
  };
}

// --------------------------------------------------------------------------- //
// Strenge Prüfung eines Live-Raumstands (Datei-Import)
// --------------------------------------------------------------------------- //

const ROOM_KEYS = new Set(['format', 'version', 'revision', 'widthM', 'depthM', 'satellites', 'subs', 'anchors',
  'overrides', 'sources', 'deviceMap', 'muted', 'soloId', 'panLaw', 'listenerM', 'sourceProps',
  'importedSpeakers', 'sceneAlgorithm', 'presetGlobal', 'output']);

/** Prüft einen Live-Raumstand streng; Ergebnis normalisiert, unbekannte Felder verworfen. */
export function validateRoomStrict(raw: unknown):
  { ok: true; room: SpatialRoomSetup; ignored: string[] } | { ok: false; errors: string[] } {
  if (!isObj(raw)) return { ok: false, errors: ['Raumstand fehlt'] };
  const errors: string[] = [];
  if (!(ROOM_SETUP_READABLE_VERSIONS as readonly unknown[]).includes(raw.version)) errors.push('Unbekannte Raumversion');
  if (raw.version === 2 && raw.format !== ROOM_SETUP_FORMAT) errors.push('Formatkennung fehlt');
  if (raw.revision !== undefined && !(Number.isSafeInteger(raw.revision) && (raw.revision as number) >= 0))
    errors.push('Ungültige Revision');
  for (const k of ['widthM', 'depthM'] as const)
    if (!finite(raw[k]) || raw[k] < ROOM_MIN_M || raw[k] > ROOM_MAX_M) errors.push(`${k} außerhalb ${ROOM_MIN_M}–${ROOM_MAX_M} m`);
  if (![12, 16, 18, 24, 32].includes(raw.satellites as number)) errors.push('Ungültige Satellitenzahl');
  if (![0, 1, 2].includes(raw.subs as number)) errors.push('Ungültige Subzahl');
  if (raw.anchors !== undefined) {
    const a = raw.anchors;
    if (!isObj(a) || typeof a.enabled !== 'boolean' || !coordOk(a.left) || !coordOk(a.right)) errors.push('Ungültige Anker');
  }
  const table = (name: string, check: (v: unknown) => boolean) => {
    const t = raw[name];
    if (t === undefined) return;
    if (!isObj(t)) { errors.push(`${name}: kein Objekt`); return; }
    const entries = Object.entries(t);
    if (entries.length > MAX_ROOM_ENTRIES) errors.push(`${name}: mehr als ${MAX_ROOM_ENTRIES} Einträge`);
    for (const [id, v] of entries) {
      if (!isRoomId(id)) errors.push(`${name}: ungültige ID`);
      else if (!check(v)) errors.push(`${name}.${id}: ungültiger Wert`);
    }
  };
  table('overrides', (v) => coordOk(v) && (isObj(v) && (v.locked === undefined || typeof v.locked === 'boolean')));
  table('sources', coordOk);
  table('deviceMap', (v) => v === null || (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) < 256));
  table('muted', (v) => typeof v === 'boolean');
  table('sourceProps', isObj);
  if (raw.soloId !== undefined && raw.soloId !== null && !isRoomId(raw.soloId)) errors.push('Ungültiges Solo');
  if (raw.panLaw !== undefined && !SPATIAL_PAN_LAWS.includes(raw.panLaw as SpatialPanLaw)) errors.push('Unbekanntes Panning-Gesetz');
  if (raw.listenerM !== undefined && !coordOk(raw.listenerM)) errors.push('Ungültige Hörposition');
  if (raw.sceneAlgorithm !== undefined && !['vbap2d', 'dbap2d', 'hoa2d'].includes(raw.sceneAlgorithm as string))
    errors.push('Unbekannter Algorithmus');
  if (raw.presetGlobal !== undefined && !isObj(raw.presetGlobal)) errors.push('Ungültige Preset-Globalwerte');
  if (raw.output !== undefined && !normalizeOutputDevices(raw.output)) errors.push('Ungültige Geräteprofile');
  if (raw.importedSpeakers !== undefined) {
    const list = raw.importedSpeakers;
    if (!Array.isArray(list) || list.length > MAX_ROOM_ENTRIES) errors.push('Ungültige importierte Lautsprecher');
    else for (const sp of list)
      if (!isObj(sp) || !isRoomId(sp.id) || (sp.origin !== 'xy' && sp.origin !== 'scene-v2') || !coordOk(sp.positionM))
        errors.push('Ungültiger importierter Lautsprecher');
  }
  if (errors.length) return { ok: false, errors };
  const ignored = Object.keys(raw).filter((k) => !ROOM_KEYS.has(k)).sort();
  return { ok: true, room: normalizeRoomSetup(raw), ignored };
}

// --------------------------------------------------------------------------- //
// Preset-Datei (Export/Import per Nutzeraktion)
// --------------------------------------------------------------------------- //

interface SpatialRoomPresetFile {
  format: typeof SPATIAL_ROOM_PRESET_FORMAT;
  formatVersion: typeof SPATIAL_ROOM_PRESET_VERSION;
  name?: string;
  room: SpatialRoomSetup;
}

/** Deterministische Exportdatei (ohne Zeitstempel → Round-Trip bitgleich). */
export function serializeSpatialRoomPreset(room: SpatialRoomSetup, name?: string): string {
  const file: SpatialRoomPresetFile = {
    format: SPATIAL_ROOM_PRESET_FORMAT, formatVersion: SPATIAL_ROOM_PRESET_VERSION,
    ...(name ? { name: name.slice(0, 120) } : {}),
    room: normalizeRoomSetup(room),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export function spatialRoomPresetFileName(now: Date = new Date()): string {
  return `audiomonastry-spatial-room-${now.toISOString().slice(0, 10)}.json`;
}

type SpatialPresetError = 'CANCELLED' | 'TOO_LARGE' | 'INVALID_JSON' | 'INVALID_SCHEMA' | 'UNSUPPORTED_VERSION' | 'NOT_HOLDER';
export type SpatialPresetParseResult =
  | { ok: true; room: SpatialRoomSetup; name?: string; source: 'preset' | 'spatialMONK-v1' | 'scene-v2'; ignored: string[];
    /** Satellitenzahl der Datei, wenn das Club-Setup sie nicht kennt (z. B. 18 → 16). */ convertedFrom?: number }
  | { ok: false; error: SpatialPresetError; message: string };

const fail = (error: SpatialPresetError, message: string): SpatialPresetParseResult => ({ ok: false, error, message });

const converted = (from: number, room: SpatialRoomSetup) => from !== room.satellites ? { convertedFrom: from } : {};

/**
 * Liest eine Datei: eigenes Preset-Format, ein `spatialMONK-v1`-Preset oder
 * eine SceneV2-Szene. Alles wird streng geprüft und ins Live-Format migriert.
 */
export function parseSpatialRoomPreset(text: string): SpatialPresetParseResult {
  if (typeof text !== 'string' || text.length > MAX_SPATIAL_PRESET_FILE_CHARS) return fail('TOO_LARGE', 'Datei ist zu groß.');
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return fail('INVALID_JSON', 'Keine gültige JSON-Datei.'); }
  if (!isObj(raw)) return fail('INVALID_SCHEMA', 'Keine spatialMONK-Datei.');
  if (raw.format === SPATIAL_ROOM_PRESET_FORMAT) {
    if (raw.formatVersion !== SPATIAL_ROOM_PRESET_VERSION)
      return fail('UNSUPPORTED_VERSION', `Formatversion ${String(raw.formatVersion)} wird nicht unterstützt.`);
    if (raw.name !== undefined && typeof raw.name !== 'string') return fail('INVALID_SCHEMA', 'Ungültiger Name.');
    const v = validateRoomStrict(raw.room);
    if (!v.ok) return fail('INVALID_SCHEMA', v.errors.slice(0, 5).join('; '));
    const envIgnored = Object.keys(raw).filter((k) => !['format', 'formatVersion', 'name', 'room'].includes(k)).sort();
    return { ok: true, room: v.room, source: 'preset', ignored: [...envIgnored, ...v.ignored.map((k) => 'room.' + k)],
      ...(typeof raw.name === 'string' ? { name: raw.name.slice(0, 120) } : {}),
      ...converted((raw.room as { satellites: number }).satellites, v.room) };
  }
  if (raw.version === 'spatialMONK-v1') {
    if (!Array.isArray(raw.sources) || raw.sources.length > MAX_ROOM_ENTRIES) return fail('INVALID_SCHEMA', 'Ungültige v1-Quellen.');
    for (const s of raw.sources)
      if (!isObj(s) || !finite(s.az) || !finite(s.dist) || Math.abs(s.dist) > MAX_ROOM_COORD_M)
        return fail('INVALID_SCHEMA', 'Ungültige v1-Quelle.');
    return { ok: true, room: migrateSpatialPresetV1(raw), source: 'spatialMONK-v1', ignored: [] };
  }
  if (raw.schemaVersion === 2) {
    const m = migrateSceneV2(raw);
    if (!m.ok) return fail('INVALID_SCHEMA', m.errors.slice(0, 5).join('; '));
    const sats = (raw.speakers as { role?: unknown }[]).filter((p) => p.role === 'satellite').length;
    return { ok: true, room: m.room, source: 'scene-v2', ignored: [], ...converted(sats, m.room) };
  }
  return fail('INVALID_SCHEMA', 'Keine spatialMONK-Datei (Format unbekannt).');
}

export interface SpatialRoomImportTarget {
  isHolder(): boolean;
  current(): SpatialRoomSetup;
  write(room: SpatialRoomSetup): void;
  flush(): void;
  /** Sichtbare Bestätigung einer geänderten Kanalzahl; ohne sie wird nichts geschrieben. */
  confirmConversion(from: number, to: number): boolean;
}

/**
 * Import: zuerst Halter/Delegation prüfen (sonst nichts lesen, nichts
 * schreiben), dann Datei prüfen; Revision des aktuellen Stands +1.
 */
export function importSpatialRoomPresetText(text: string, target: SpatialRoomImportTarget): SpatialPresetParseResult {
  if (!target.isHolder()) return fail('NOT_HOLDER', 'Import nur für den Halter des Plugins.');
  const r = parseSpatialRoomPreset(text);
  if (!r.ok) return r;
  if (r.convertedFrom !== undefined && !target.confirmConversion(r.convertedFrom, r.room.satellites))
    return fail('CANCELLED', 'Kanalzahl nicht bestätigt, nichts geändert.');
  // Ohne eigene Geräteprofile in der Datei bleiben die Anschlüsse vor Ort erhalten.
  const current = target.current();
  const next = withRoomRevision(current, current.output && !r.room.output ? { ...r.room, output: current.output } : r.room);
  target.write(next);
  target.flush();
  return { ...r, room: next };
}
