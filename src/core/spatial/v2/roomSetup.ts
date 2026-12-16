import type { SpatialVec2 } from './model';
import { normalizePanLaw, DEFAULT_SPATIAL_PAN_LAW, type SpatialPanLaw } from './panLaw';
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
export const ROOM_SETUP_VERSION = 1 as const;
export const ROOM_MIN_M = 1;
export const ROOM_MAX_M = 100;
/** Mindestabstand zweier Lautsprecher (Mittelpunkt zu Mittelpunkt). */
export const DEFAULT_MIN_SPEAKER_DISTANCE_M = 0.3;

export interface RoomSpeakerOverride { x: number; y: number; locked: boolean }
export interface RoomAnchors { enabled: boolean; left: SpatialVec2; right: SpatialVec2 }
export interface SpatialRoomSetup {
  version: typeof ROOM_SETUP_VERSION;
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
}

export const DEFAULT_ROOM_SETUP: SpatialRoomSetup = Object.freeze({
  version: ROOM_SETUP_VERSION,
  widthM: 8, depthM: 8, satellites: 16, subs: 0,
  anchors: { enabled: false, left: { x: -2, y: 4 }, right: { x: 2, y: 4 } },
  overrides: {}, sources: {}, deviceMap: {}, muted: {}, soloId: null,
  panLaw: DEFAULT_SPATIAL_PAN_LAW,
}) as SpatialRoomSetup;

export type RoomWarningCode =
  | 'min-distance' | 'outside-room' | 'device-conflict' | 'anchor-invalid' | 'plan-invalid';
export interface RoomWarning { code: RoomWarningCode; ids: string[]; message: string }

export type RoomSpeakerKind = 'anchor' | 'auto' | 'edited' | 'locked' | 'sub';
export interface RoomSpeaker {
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
    if (p && id) overrides[id] = { ...p, locked: isObj(o) && o.locked === true };
  }
  const sources: Record<string, SpatialVec2> = {};
  if (isObj(v.sources)) for (const [id, s] of Object.entries(v.sources)) {
    const p = vec(s); if (p && id) sources[id] = p;
  }
  const deviceMap: Record<string, number | null> = {};
  if (isObj(v.deviceMap)) for (const [id, ch] of Object.entries(v.deviceMap)) {
    if (ch === null) deviceMap[id] = null;
    else if (Number.isSafeInteger(ch) && (ch as number) >= 0 && (ch as number) < 256) deviceMap[id] = ch as number;
  }
  const muted: Record<string, boolean> = {};
  if (isObj(v.muted)) for (const [id, m] of Object.entries(v.muted)) if (id && m === true) muted[id] = true;
  const soloId = typeof v.soloId === 'string' && v.soloId ? v.soloId : null;
  return {
    version: ROOM_SETUP_VERSION,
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
  };
}

/** Alter Club-Setup-Stand (`spatialmonk-club-setup-v3`). */
interface LegacyClubPrefs {
  widthM?: unknown; depthM?: unknown; satellites?: unknown; subs?: unknown;
  lockStereo?: unknown; leftX?: unknown; leftY?: unknown; rightX?: unknown; rightY?: unknown;
}
/** Alter quadratischer XY-Controller (`spatialmonk-v2-xy-room-ui`). */
interface LegacyXyPrefs { sideM?: unknown; satellites?: unknown; subs?: unknown }

/**
 * Migration: vorhandener Session-Abschnitt hat Vorrang; sonst alter Club-Stand,
 * sonst alter Quadrat-Stand. Alte Quadrat-Korrekturen (`sat-NN`) passen zu keiner
 * Wandposition und werden nicht übernommen; ihre Anzahl wird gemeldet.
 */
export function migrateRoomSetup(input: {
  room?: unknown; club?: unknown; xy?: unknown;
}): { setup: SpatialRoomSetup; migratedFrom: 'room' | 'club' | 'xy' | 'default'; droppedOverrides: number } {
  if (isObj(input.room) && input.room.version === ROOM_SETUP_VERSION)
    return { setup: normalizeRoomSetup(input.room), migratedFrom: 'room', droppedOverrides: 0 };
  if (isObj(input.club)) {
    const c = input.club as LegacyClubPrefs;
    const d = DEFAULT_ROOM_SETUP.anchors;
    const n = (v: unknown, f: number) => finite(v) ? v : f;
    return { migratedFrom: 'club', droppedOverrides: 0, setup: normalizeRoomSetup({
      widthM: c.widthM, depthM: c.depthM, satellites: c.satellites, subs: c.subs,
      anchors: { enabled: c.lockStereo === true,
        left: { x: n(c.leftX, d.left.x), y: n(c.leftY, d.left.y) },
        right: { x: n(c.rightX, d.right.x), y: n(c.rightY, d.right.y) } },
    }) };
  }
  if (isObj(input.xy)) {
    const x = input.xy as LegacyXyPrefs & { speakerOverrides?: unknown };
    const side = dim(x.sideM, DEFAULT_ROOM_SETUP.widthM);
    return { migratedFrom: 'xy',
      droppedOverrides: isObj(x.speakerOverrides) ? Object.keys(x.speakerOverrides).length : 0,
      setup: normalizeRoomSetup({ widthM: side, depthM: side, satellites: x.satellites, subs: x.subs }) };
  }
  return { setup: normalizeRoomSetup(null), migratedFrom: 'default', droppedOverrides: 0 };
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
export interface LegacyRackObject { x?: unknown; y?: unknown; on?: unknown }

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
