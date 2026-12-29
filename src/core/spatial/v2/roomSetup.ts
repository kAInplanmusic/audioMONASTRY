import type { SpatialVec2 } from './model';
import { normalizePanLaw, DEFAULT_SPATIAL_PAN_LAW, type SpatialPanLaw } from './panLaw';
import { normalizeOutputDevices, type SpatialOutputDevices } from './deviceProfile';
import { planClubSpeakers, SPATIAL_CLUB_COUNTS, type ClubPlan, type SpatialClubCount } from './clubPlanner';

/**
 * spatialMONK · ein Raumzustand (TODO 5.1 „Ein Rack, eine Quelle“ + „Raum-Editor“).
 *
 * Reine, deterministische Planungslogik ohne React, Audio oder Speicher.
 * Der Zustand lebt im Session-Stand des spatial-Plugins (Abschnitt `room`);
 * schreiben darf nur der Halter bzw. eine gültige Delegation (Store prüft).
 *
 * Positionen: Meter, Mittelpunkt (0,0), +X rechts, +Y vorne, Ohrhöhe.
 * Auto-Plan = clubPlanner (12 = 3/Wand; 16 = 3/Wand + 4 Ecken; 24 = 5/Wand +
 * Ecken; 32 = 7/Wand + Ecken). L/R-Anker verbrauchen zwei Plätze.
 * Korrekturen werden nie still verschoben oder geklemmt: Konflikte erscheinen
 * als Warnung.
 */
const ROOM_SETUP_VERSION = 2 as const;
/** Explizite Formatkennung des Live-Raumstands (SP-P1-01). */
export const ROOM_SETUP_FORMAT = 'spatialMONK-room' as const;
/** Ältere, noch lesbare Live-Versionen (v1 ohne Revision/Format). */
export const ROOM_SETUP_READABLE_VERSIONS = [1, 2] as const;
export const ROOM_MIN_M = 1;
export const ROOM_MAX_M = 100;
/** Mindestabstand zweier Lautsprecher (Mittelpunkt zu Mittelpunkt). */
const DEFAULT_MIN_SPEAKER_DISTANCE_M = 0.3;

interface RoomSpeakerOverride { x: number; y: number; locked: boolean }
interface RoomAnchors { enabled: boolean; left: SpatialVec2; right: SpatialVec2 }
type SpatialSourceKind = 'mono' | 'stereo-pair' | 'bed';
/** Ursprüngliche Polarangaben eines `spatialMONK-v1`-Presets (verlustfreie Rückprojektion). */
interface SpatialLegacyPolar { id: number; az: number; el: number; dist: number; gain: number }
/** Zusätzliche Quelleigenschaften (aus SceneV2/v1-Presets übernommen; alle optional). */
export interface SpatialSourceProps {
  order?: number; name?: string; color?: string; track?: string;
  kind?: SpatialSourceKind; pluginId?: string; channelId?: string;
  gainDb?: number; spread?: number; width?: number;
  enabled?: boolean; muted?: boolean; revision?: number;
  legacyPolar?: SpatialLegacyPolar;
}
/**
 * Lautsprecher aus fremden Layouts (alter Quadrat-Stand `speakerOverrides`,
 * SceneV2-Lautsprecher), deren IDs nicht zum Wandplan passen. Sie werden
 * unverändert aufbewahrt (verlustfrei), aber nicht in den Wandplan gemischt.
 */
export interface SpatialImportedSpeaker {
  id: string; origin: 'xy' | 'scene-v2';
  role: 'satellite' | 'subwoofer';
  positionM: SpatialVec2; outputChannel: number | null;
  trimDb: number; delayMs: number; polarity: 1 | -1; locked: boolean;
}
type SpatialSceneAlgorithm = 'vbap2d' | 'dbap2d' | 'hoa2d';
/** Globale Werte eines `spatialMONK-v1`-Presets (aufbewahrt für Rückprojektion). */
interface SpatialPresetGlobal { quality: string; listenerRot: number; masterGain: number; hrtf: string; layout?: string }
export interface SpatialRoomSetup {
  format: typeof ROOM_SETUP_FORMAT;
  version: typeof ROOM_SETUP_VERSION;
  /** Steigt bei jeder inhaltlichen Änderung um 1 (`withRoomRevision`). */
  revision: number;
  widthM: number;
  depthM: number;
  satellites: SpatialClubCount;
  subs: 0 | 1 | 2;
  anchors: RoomAnchors;
  /** Manuelle Korrekturen je Lautsprecher-ID; `locked` überlebt Neuberechnung. */
  overrides: Record<string, RoomSpeakerOverride>;
  /** Quellpositionen in Metern je Quell-/Kanal-ID. */
  sources: Record<string, SpatialVec2>;
  /** Gerätezuordnung: Lautsprecher-ID → nullbasierter Ausgangskanal (nie aus Position abgeleitet). */
  deviceMap: Record<string, number | null>;
  /** Stummgeschaltete Satelliten je Lautsprecher-ID (Session, nur Halter/Delegation schreibt). */
  muted: Record<string, boolean>;
  /** Solo eines Satelliten (alle anderen stumm, Pegel begrenzt; siehe roomMonitorPlan). */
  soloId: string | null;
  /** Panning-Gesetz des Monitor-Busses (`panLaw.ts`); fehlt in alten Ständen → Default. */
  panLaw: SpatialPanLaw;
  /** Hörposition (SceneV2); Standard Mitte. */
  listenerM: SpatialVec2;
  sourceProps: Record<string, SpatialSourceProps>;
  importedSpeakers: SpatialImportedSpeaker[];
  /** Nur vorhanden, wenn aus SceneV2 übernommen. */
  sceneAlgorithm?: SpatialSceneAlgorithm;
  /** Nur vorhanden, wenn aus einem `spatialMONK-v1`-Preset übernommen. */
  presetGlobal?: SpatialPresetGlobal;
  /** Gewähltes Ausgabegerät und Profile je Gerät (Anschlüsse, Rate); fehlt = nur virtuell. */
  output?: SpatialOutputDevices;
}

export const DEFAULT_ROOM_SETUP: SpatialRoomSetup = Object.freeze({
  format: ROOM_SETUP_FORMAT,
  version: ROOM_SETUP_VERSION,
  revision: 0,
  widthM: 8, depthM: 8, satellites: 16, subs: 0,
  anchors: { enabled: false, left: { x: -2, y: 4 }, right: { x: 2, y: 4 } },
  overrides: {}, sources: {}, deviceMap: {}, muted: {}, soloId: null,
  panLaw: DEFAULT_SPATIAL_PAN_LAW,
  listenerM: { x: 0, y: 0 }, sourceProps: {}, importedSpeakers: [],
}) as SpatialRoomSetup;

/** Verbotene Schlüssel (Prototyp-Verschmutzung) – nie als ID übernehmen. */
const FORBIDDEN_IDS = new Set(['__proto__', 'prototype', 'constructor']);
const ROOM_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const isRoomId = (id: unknown): id is string =>
  typeof id === 'string' && ROOM_ID_PATTERN.test(id) && !FORBIDDEN_IDS.has(id);

type RoomWarningCode =
  | 'min-distance' | 'outside-room' | 'device-conflict' | 'anchor-invalid' | 'plan-invalid';
interface RoomWarning { code: RoomWarningCode; ids: string[]; message: string }

type RoomSpeakerKind = 'anchor' | 'auto' | 'edited' | 'locked' | 'sub';
interface RoomSpeaker {
  id: string;
  kind: RoomSpeakerKind;
  role: 'satellite' | 'subwoofer';
  positionM: SpatialVec2;
  /** Auto-Plan-Position (Anker: gemessene Koordinate). */
  autoM: SpatialVec2;
  outputChannel: number | null;
}
export interface RoomLayout {
  speakers: RoomSpeaker[];
  warnings: RoomWarning[];
  plan: ClubPlan | null;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const vec = (v: unknown): SpatialVec2 | null =>
  isObj(v) && finite(v.x) && finite(v.y) ? { x: v.x, y: v.y } : null;
const dim = (n: unknown, fallback: number) =>
  finite(n) && n >= ROOM_MIN_M && n <= ROOM_MAX_M ? n : fallback;

/** Alte Auswahl 12/16/18/24 → 12/16/24/32 (18 war nie ein Wandplan; nächster gültiger Wert 16). */
export function normalizeSatelliteCount(n: unknown): SpatialClubCount {
  if (SPATIAL_CLUB_COUNTS.includes(n as SpatialClubCount)) return n as SpatialClubCount;
  if (n === 18) return 16;
  return DEFAULT_ROOM_SETUP.satellites;
}

/** Validiert einen gespeicherten v1-Raumzustand; ungültige Felder fallen auf Standard. */
export function normalizeRoomSetup(raw: unknown): SpatialRoomSetup {
  const v = isObj(raw) ? raw : {};
  const a = isObj(v.anchors) ? v.anchors : {};
  const overrides: Record<string, RoomSpeakerOverride> = {};
  if (isObj(v.overrides)) for (const [id, o] of Object.entries(v.overrides)) {
    const p = vec(o);
    if (p && isRoomId(id)) overrides[id] = { ...p, locked: isObj(o) && o.locked === true };
  }
  const sources: Record<string, SpatialVec2> = {};
  if (isObj(v.sources)) for (const [id, s] of Object.entries(v.sources)) {
    const p = vec(s); if (p && isRoomId(id)) sources[id] = p;
  }
  const deviceMap: Record<string, number | null> = {};
  if (isObj(v.deviceMap)) for (const [id, ch] of Object.entries(v.deviceMap)) {
    if (!isRoomId(id)) continue;
    if (ch === null) deviceMap[id] = null;
    else if (Number.isSafeInteger(ch) && (ch as number) >= 0 && (ch as number) < 256) deviceMap[id] = ch as number;
  }
  const muted: Record<string, boolean> = {};
  if (isObj(v.muted)) for (const [id, m] of Object.entries(v.muted)) if (isRoomId(id) && m === true) muted[id] = true;
  const soloId = typeof v.soloId === 'string' && v.soloId ? v.soloId : null;
  const sourceProps: Record<string, SpatialSourceProps> = {};
  if (isObj(v.sourceProps)) for (const [id, p] of Object.entries(v.sourceProps)) {
    if (isRoomId(id) && isObj(p)) sourceProps[id] = normalizeSourceProps(p);
  }
  const importedSpeakers: SpatialImportedSpeaker[] = [];
  const seen = new Set<string>();
  if (Array.isArray(v.importedSpeakers)) for (const sp of v.importedSpeakers) {
    const n = normalizeImportedSpeaker(sp);
    if (n && !seen.has(n.origin + '/' + n.id)) { seen.add(n.origin + '/' + n.id); importedSpeakers.push(n); }
  }
  const out: SpatialRoomSetup = {
    format: ROOM_SETUP_FORMAT,
    version: ROOM_SETUP_VERSION,
    revision: Number.isSafeInteger(v.revision) && (v.revision as number) >= 0 ? v.revision as number : 0,
    widthM: dim(v.widthM, DEFAULT_ROOM_SETUP.widthM),
    depthM: dim(v.depthM, DEFAULT_ROOM_SETUP.depthM),
    satellites: normalizeSatelliteCount(v.satellites),
    subs: ([0, 1, 2] as const).includes(v.subs as 0) ? v.subs as 0 | 1 | 2 : 0,
    anchors: {
      enabled: a.enabled === true,
      left: vec(a.left) ?? { ...DEFAULT_ROOM_SETUP.anchors.left },
      right: vec(a.right) ?? { ...DEFAULT_ROOM_SETUP.anchors.right },
    },
    overrides, sources, deviceMap, muted, soloId,
    panLaw: normalizePanLaw(v.panLaw),
    listenerM: vec(v.listenerM) ?? { x: 0, y: 0 },
    sourceProps, importedSpeakers,
  };
  if ((['vbap2d', 'dbap2d', 'hoa2d'] as const).includes(v.sceneAlgorithm as 'vbap2d'))
    out.sceneAlgorithm = v.sceneAlgorithm as SpatialSceneAlgorithm;
  if (isObj(v.presetGlobal)) {
    const g = v.presetGlobal;
    out.presetGlobal = {
      quality: typeof g.quality === 'string' ? g.quality.slice(0, 32) : 'medium',
      listenerRot: finite(g.listenerRot) ? g.listenerRot : 0,
      masterGain: finite(g.masterGain) ? g.masterGain : 1,
      hrtf: typeof g.hrtf === 'string' ? g.hrtf.slice(0, 64) : 'default',
      ...(typeof g.layout === 'string' ? { layout: g.layout.slice(0, 32) } : {}),
    };
  }
  const output = normalizeOutputDevices(v.output);
  if (output) out.output = output;
  return out;
}

const str = (v: unknown, max: number) => typeof v === 'string' ? v.slice(0, max) : undefined;
function normalizeSourceProps(p: Record<string, unknown>): SpatialSourceProps {
  const o: SpatialSourceProps = {};
  if (Number.isSafeInteger(p.order) && (p.order as number) >= 0) o.order = p.order as number;
  const name = str(p.name, 120); if (name !== undefined) o.name = name;
  const color = str(p.color, 32); if (color !== undefined) o.color = color;
  const track = str(p.track, 64); if (track !== undefined) o.track = track;
  if ((['mono', 'stereo-pair', 'bed'] as const).includes(p.kind as 'mono')) o.kind = p.kind as SpatialSourceKind;
  const pid = str(p.pluginId, 64); if (pid !== undefined) o.pluginId = pid;
  const cid = str(p.channelId, 64); if (cid !== undefined) o.channelId = cid;
  if (finite(p.gainDb)) o.gainDb = p.gainDb;
  if (finite(p.spread) && p.spread >= 0 && p.spread <= 1) o.spread = p.spread;
  if (finite(p.width) && p.width >= 0 && p.width <= 2) o.width = p.width;
  if (typeof p.enabled === 'boolean') o.enabled = p.enabled;
  if (typeof p.muted === 'boolean') o.muted = p.muted;
  if (Number.isSafeInteger(p.revision) && (p.revision as number) >= 0) o.revision = p.revision as number;
  const lp = p.legacyPolar;
  if (isObj(lp) && finite(lp.id) && finite(lp.az) && finite(lp.el) && finite(lp.dist) && finite(lp.gain))
    o.legacyPolar = { id: lp.id, az: lp.az, el: lp.el, dist: lp.dist, gain: lp.gain };
  return o;
}
function normalizeImportedSpeaker(raw: unknown): SpatialImportedSpeaker | null {
  if (!isObj(raw) || !isRoomId(raw.id) || (raw.origin !== 'xy' && raw.origin !== 'scene-v2')) return null;
  const p = vec(raw.positionM); if (!p) return null;
  const ch = raw.outputChannel;
  return {
    id: raw.id, origin: raw.origin,
    role: raw.role === 'subwoofer' ? 'subwoofer' : 'satellite',
    positionM: p,
    outputChannel: Number.isSafeInteger(ch) && (ch as number) >= 0 && (ch as number) < 256 ? ch as number : null,
    trimDb: finite(raw.trimDb) ? raw.trimDb : 0,
    delayMs: finite(raw.delayMs) && raw.delayMs >= 0 ? raw.delayMs : 0,
    polarity: raw.polarity === -1 ? -1 : 1,
    locked: raw.locked === true,
  };
}

/** Inhaltsvergleich ohne Revision (stabile Reihenfolge durch normalizeRoomSetup). */
function sameRoomContent(a: SpatialRoomSetup, b: SpatialRoomSetup): boolean {
  const strip = (r: SpatialRoomSetup) => JSON.stringify({ ...normalizeRoomSetup(r), revision: 0 });
  return strip(a) === strip(b);
}

/**
 * Revision fortschreiben: inhaltliche Änderung → `prev.revision + 1`, sonst
 * unverändert. Jeder Schreibpfad des Halters läuft hierüber.
 */
export function withRoomRevision(prev: SpatialRoomSetup, next: SpatialRoomSetup): SpatialRoomSetup {
  if (sameRoomContent(prev, next)) return { ...next, revision: prev.revision };
  return { ...next, revision: prev.revision + 1 };
}

/** Alter Club-Setup-Stand (`spatialmonk-club-setup-v3`). */
interface LegacyClubPrefs {
  widthM?: unknown; depthM?: unknown; satellites?: unknown; subs?: unknown;
  lockStereo?: unknown; leftX?: unknown; leftY?: unknown; rightX?: unknown; rightY?: unknown;
}
/** Alter quadratischer XY-Controller (`spatialmonk-v2-xy-room-ui`). */
interface LegacyXyPrefs { sideM?: unknown; satellites?: unknown; subs?: unknown }

/**
 * Migration: vorhandener Session-Abschnitt (v1 oder v2) hat Vorrang; sonst alter
 * Club-Stand, sonst alter Quadrat-Stand. Alte Quadrat-Korrekturen (`sat-NN`)
 * passen zu keiner Wandposition: sie werden verlustfrei als
 * `importedSpeakers` (Herkunft `xy`) aufbewahrt, nicht in den Wandplan gemischt.
 */
export function migrateRoomSetup(input: {
  room?: unknown; club?: unknown; xy?: unknown;
}): { setup: SpatialRoomSetup; migratedFrom: 'room' | 'club' | 'xy' | 'default'; preservedOverrides: number } {
  if (isObj(input.room) && (ROOM_SETUP_READABLE_VERSIONS as readonly unknown[]).includes(input.room.version))
    return { setup: normalizeRoomSetup(input.room), migratedFrom: 'room', preservedOverrides: 0 };
  if (isObj(input.club)) {
    const c = input.club as LegacyClubPrefs;
    const d = DEFAULT_ROOM_SETUP.anchors;
    const n = (v: unknown, f: number) => finite(v) ? v : f;
    return { migratedFrom: 'club', preservedOverrides: 0, setup: normalizeRoomSetup({
      widthM: c.widthM, depthM: c.depthM, satellites: c.satellites, subs: c.subs,
      anchors: { enabled: c.lockStereo === true,
        left: { x: n(c.leftX, d.left.x), y: n(c.leftY, d.left.y) },
        right: { x: n(c.rightX, d.right.x), y: n(c.rightY, d.right.y) } },
    }) };
  }
  if (isObj(input.xy)) {
    const x = input.xy as LegacyXyPrefs & { speakerOverrides?: unknown };
    const side = dim(x.sideM, DEFAULT_ROOM_SETUP.widthM);
    const importedSpeakers: SpatialImportedSpeaker[] = [];
    if (isObj(x.speakerOverrides)) for (const [id, o] of Object.entries(x.speakerOverrides)) {
      const p = vec(o);
      if (!p || !isRoomId(id)) continue;
      importedSpeakers.push({ id, origin: 'xy', role: 'satellite', positionM: p, outputChannel: null,
        trimDb: 0, delayMs: 0, polarity: 1, locked: isObj(o) && o.locked === true });
    }
    return { migratedFrom: 'xy', preservedOverrides: importedSpeakers.length,
      setup: normalizeRoomSetup({ widthM: side, depthM: side, satellites: x.satellites, subs: x.subs, importedSpeakers }) };
  }
  return { setup: normalizeRoomSetup(null), migratedFrom: 'default', preservedOverrides: 0 };
}

export interface LegacyRoomConversion { from: number; to: SpatialClubCount; subs: number; kept: number; square: boolean }

/**
 * Was sich ändert, wenn ein alter Stand als Club-Setup gespeichert wird; null = nichts zu bestätigen.
 * Der alte Stand bleibt unverändert, bis der Halter die neue Kanalzahl bestätigt (AM-07).
 */
export function legacyRoomConversion(input: { room?: unknown; club?: unknown; xy?: unknown }): LegacyRoomConversion | null {
  const { setup, migratedFrom, preservedOverrides } = migrateRoomSetup(input);
  if (migratedFrom === 'default') return null;
  const raw = input[migratedFrom] as { satellites?: unknown };
  const from = finite(raw.satellites) ? raw.satellites : setup.satellites;
  if (migratedFrom !== 'xy' && from === setup.satellites) return null;
  return { from, to: setup.satellites, subs: setup.subs, kept: preservedOverrides, square: migratedFrom === 'xy' };
}

/**
 * Deterministischer Raumplan: Auto-Plan → Korrekturen → Prüfungen.
 * Nichts wird still verschoben; jede Abweichung erzeugt eine Warnung.
 */
export function planRoomLayout(setup: SpatialRoomSetup,
  minDistanceM = DEFAULT_MIN_SPEAKER_DISTANCE_M): RoomLayout {
  const warnings: RoomWarning[] = [];
  const { widthM: w, depthM: d } = setup;
  const fixed = setup.anchors.enabled ? [
    { id: 'L', positionM: { ...setup.anchors.left } },
    { id: 'R', positionM: { ...setup.anchors.right } },
  ] : [];
  let plan: ClubPlan | null = null;
  try {
    plan = planClubSpeakers({ widthM: w, depthM: d, satellites: setup.satellites,
      subwoofers: setup.subs, fixedSpeakers: fixed });
  } catch (e) {
    if (fixed.length) {
      warnings.push({ code: 'anchor-invalid', ids: ['L', 'R'],
        message: 'L/R-Anker ungültig (außerhalb des Raums, doppelt oder am Hörplatz) – Plan ohne Anker.' });
      try {
        plan = planClubSpeakers({ widthM: w, depthM: d, satellites: setup.satellites, subwoofers: setup.subs });
      } catch { plan = null; }
    }
    if (!plan) {
      warnings.push({ code: 'plan-invalid', ids: [],
        message: e instanceof Error ? e.message : 'Raumplan ungültig' });
      return { speakers: [], warnings, plan: null };
    }
  }
  const speakers: RoomSpeaker[] = [];
  const add = (id: string, role: RoomSpeaker['role'], auto: SpatialVec2, isAnchor: boolean) => {
    const o = isAnchor ? undefined : setup.overrides[id];
    const kind: RoomSpeakerKind = role === 'subwoofer' && !o ? 'sub'
      : isAnchor ? 'anchor' : o ? (o.locked ? 'locked' : 'edited') : role === 'subwoofer' ? 'sub' : 'auto';
    speakers.push({ id, role, kind, autoM: { x: r3(auto.x), y: r3(auto.y) },
      positionM: o ? { x: o.x, y: o.y } : { x: r3(auto.x), y: r3(auto.y) },
      outputChannel: setup.deviceMap[id] ?? null });
  };
  // Stabile Reihenfolge: Anker, dann Plan in Azimut-Reihenfolge, dann Subs.
  for (const s of plan.satellites) add(s.id, 'satellite', s.positionM, fixed.some((f) => f.id === s.id));
  const anchorRank = (s: RoomSpeaker) => s.kind === 'anchor' ? (s.id === 'L' ? 0 : 1) : 2;
  speakers.sort((a, b) => anchorRank(a) - anchorRank(b));
  for (const s of plan.subwoofers) add(s.id, 'subwoofer', s.positionM, false);

  const eps = 1e-9;
  for (const s of speakers) {
    if (Math.abs(s.positionM.x) > w / 2 + eps || Math.abs(s.positionM.y) > d / 2 + eps)
      warnings.push({ code: 'outside-room', ids: [s.id],
        message: `${s.id} liegt außerhalb des Raums (${w} × ${d} m).` });
  }
  const sats = speakers.filter((s) => s.role === 'satellite');
  for (let i = 0; i < sats.length; i++) for (let j = i + 1; j < sats.length; j++) {
    const gap = Math.hypot(sats[i].positionM.x - sats[j].positionM.x, sats[i].positionM.y - sats[j].positionM.y);
    const [p, q] = [sats[i].id, sats[j].id].sort();
    if (gap < minDistanceM - eps)
      warnings.push({ code: 'min-distance', ids: [p, q],
        message: `${p} und ${q} nur ${gap.toFixed(2)} m auseinander (min. ${minDistanceM} m).` });
  }
  const byChannel = new Map<number, string[]>();
  for (const s of speakers) if (s.outputChannel !== null)
    byChannel.set(s.outputChannel, [...(byChannel.get(s.outputChannel) ?? []), s.id].sort());
  for (const [ch, ids] of byChannel) if (ids.length > 1)
    warnings.push({ code: 'device-conflict', ids,
      message: `Ausgang ${ch + 1} mehrfach belegt: ${ids.join(', ')}.` });
  return { speakers, warnings, plan };
}

/** Position eines Lautsprechers korrigieren (Anker: gemessene Koordinate). Kein Klemmen. */
export function editSpeaker(setup: SpatialRoomSetup, id: string, positionM: SpatialVec2,
  locked?: boolean): SpatialRoomSetup {
  if (!finite(positionM.x) || !finite(positionM.y)) return setup;
  if (id === 'L' || id === 'R') {
    const key = id === 'L' ? 'left' : 'right';
    return { ...setup, anchors: { ...setup.anchors, [key]: { x: positionM.x, y: positionM.y } } };
  }
  const prev = setup.overrides[id];
  return { ...setup, overrides: { ...setup.overrides,
    [id]: { x: positionM.x, y: positionM.y, locked: locked ?? prev?.locked ?? false } } };
}

export function setSpeakerLocked(setup: SpatialRoomSetup, id: string, locked: boolean,
  currentM?: SpatialVec2): SpatialRoomSetup {
  const prev = setup.overrides[id];
  const at = prev ?? (currentM ? { ...currentM, locked: false } : null);
  if (!at) return setup;
  return { ...setup, overrides: { ...setup.overrides, [id]: { x: at.x, y: at.y, locked } } };
}

/** Neuberechnung: freie Korrekturen verwerfen, gesperrte behalten. */
export function recomputeRoom(setup: SpatialRoomSetup): SpatialRoomSetup {
  return { ...setup, overrides: Object.fromEntries(
    Object.entries(setup.overrides).filter(([, o]) => o.locked)) };
}

/** Reset: alle Korrekturen (auch gesperrte) verwerfen; Anker und Geräte bleiben. */
export function resetRoom(setup: SpatialRoomSetup): SpatialRoomSetup {
  return { ...setup, overrides: {} };
}

/** Alter Rack-Stand: normierte Objekte (±1 = Wand) je Kanal. */
interface LegacyRackObject { x?: unknown; y?: unknown; on?: unknown }

/**
 * Einzige Quelle der Quellpositionen ist `room.sources` (Meter). Alte normierte
 * Rack-`objects` werden einmalig übernommen, sofern der Raum für die Quelle noch
 * keine Position hat (vorhandene Meterwerte haben Vorrang). `on` wandert in
 * `enabled`. Idempotent.
 */
export function migrateRackObjects(room: SpatialRoomSetup, objects: unknown): {
  room: SpatialRoomSetup; enabled: Record<string, boolean>; migrated: string[];
} {
  const enabled: Record<string, boolean> = {};
  const migrated: string[] = [];
  if (!isObj(objects)) return { room, enabled, migrated };
  const sources = { ...room.sources };
  const hw = room.widthM / 2, hd = room.depthM / 2;
  for (const [id, raw] of Object.entries(objects)) {
    if (!id || !isObj(raw)) continue;
    const o = raw as LegacyRackObject;
    if (typeof o.on === 'boolean') enabled[id] = o.on;
    if (sources[id] || !finite(o.x) || !finite(o.y)) continue;
    const nx = Math.max(-1, Math.min(1, o.x)), ny = Math.max(-1, Math.min(1, o.y));
    sources[id] = { x: r3(nx * hw), y: r3(ny * hd) };
    migrated.push(id);
  }
  return { room: migrated.length ? { ...room, sources } : room, enabled, migrated };
}

/** Normierte Sicht (±1 = Wand) einer Quelle – nur abgeleitet, nie gespeichert. */
export function sourceNormalized(room: SpatialRoomSetup, id: string): SpatialVec2 {
  const p = room.sources[id] ?? { x: 0, y: 0 };
  const n = (v: number, h: number) => Math.max(-1, Math.min(1, h > 0 ? v / h : 0));
  return { x: n(p.x, room.widthM / 2), y: n(p.y, room.depthM / 2) };
}

/** Quelle aus normierter Eingabe (XY-Pad) setzen; gespeichert wird in Metern. */
export function setSourceFromNormalized(room: SpatialRoomSetup, id: string, nx: number, ny: number): SpatialRoomSetup {
  if (!finite(nx) || !finite(ny) || !id) return room;
  const cx = Math.max(-1, Math.min(1, nx)), cy = Math.max(-1, Math.min(1, ny));
  return { ...room, sources: { ...room.sources, [id]: { x: r3(cx * room.widthM / 2), y: r3(cy * room.depthM / 2) } } };
}

/** Ausgänge, die als ungültiges Routing markiert werden (Konflikt oder fehlende Zuordnung). */
export function routingIssueIds(layout: RoomLayout): Set<string> {
  const ids = new Set<string>(layout.warnings.flatMap((w) => w.ids));
  const anyMapped = layout.speakers.some((s) => s.outputChannel !== null);
  if (anyMapped) for (const s of layout.speakers) if (s.outputChannel === null) ids.add(s.id);
  return ids;
}

/** Satellit stumm schalten/freigeben (nur Halter/Delegation ruft das; Store prüft zusätzlich). */
export function setSpeakerMuted(setup: SpatialRoomSetup, id: string, muted: boolean): SpatialRoomSetup {
  if (!id) return setup;
  const next = { ...setup.muted };
  if (muted) next[id] = true; else delete next[id];
  return { ...setup, muted: next };
}

/** Solo setzen (`null` = aus). */
export function setSpeakerSolo(setup: SpatialRoomSetup, id: string | null): SpatialRoomSetup {
  return { ...setup, soloId: id || null };
}

/** Panning-Gesetz wählen (nur Halter/Delegation; Store prüft zusätzlich). */
export function setRoomPanLaw(setup: SpatialRoomSetup, law: SpatialPanLaw): SpatialRoomSetup {
  return { ...setup, panLaw: normalizePanLaw(law) };
}

/** SP-P2-04: festes Profil 4×4 m mit 16 Satelliten, Hörplatz in der Mitte. Quellen und Geräteprofile bleiben. */
export function smallRoomProfile(setup: SpatialRoomSetup): SpatialRoomSetup {
  const clampToRoom = (v: number) => Math.max(-2, Math.min(2, v));
  return { ...setup, widthM: 4, depthM: 4, satellites: 16, overrides: {}, anchors: { ...DEFAULT_ROOM_SETUP.anchors, enabled: false },
    listenerM: { x: 0, y: 0 }, muted: {}, soloId: null,
    sources: Object.fromEntries(Object.entries(setup.sources).map(([id, p]) => [id, { x: clampToRoom(p.x), y: clampToRoom(p.y) }])) };
}
