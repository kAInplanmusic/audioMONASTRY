/**
 * recordMONK · Punch-in/Punch-out, Take-Lanes und Comping (TODO J2)
 * ================================================================
 * Reine Hilfsfunktionen (kein AudioContext, kein React), direkt testbar.
 *
 * Punch: Der Halter wählt einen Taktbereich [inBar, outBar) auf dem Raster der
 * Projekt-Taktart. Die Aufnahme nutzt den Count-in-Mechanismus (I2): mindestens
 * ein Takt Vorlauf (Pre-Roll = der Takt vor `inBar`), Start auf der vom
 * Audio-Thread gemeldeten Eins; nach dem Stopp wird der Take auf genau
 * (outBar − inBar) Takte ab dieser Eins geschnitten.
 *
 * Lanes: Takes desselben Bereichs bilden eine Lane (Metadaten im
 * Session-Plugin-Stand von `record`). Die Lane hält alle Takes
 * nicht destruktiv; das PCM liegt in der Bibliothek (Server).
 *
 * Comp: pro Takt eine gewählte Take-ID; `renderComp` baut daraus einen neuen
 * Take mit kurzen Equal-Power-Überblendungen an den Wechselgrenzen. Die
 * Originale werden nur gelesen.
 */
import { barLengthFrames } from '../audio/live/countIn';

export const MAX_PUNCH_BARS = 64;
export const MAX_TAKES_PER_LANE = 32;
export const MAX_LANES = 16;
export const COMP_CROSSFADE_MS = 5;

export interface PunchRange {
  /** Erster aufgenommener Takt (1-basiert, Projektraster). */
  inBar: number;
  /** Erster Takt NACH dem Bereich (exklusiv). */
  outBar: number;
}

export interface LaneTake {
  id: string;
  /** Bibliotheks-ID des PCM (Server). */
  sampleId: string;
  owner: string;
  created: string;
  inBar: number;
  outBar: number;
}

export interface TakeLane {
  id: string;
  inBar: number;
  outBar: number;
  takes: LaneTake[];
  /** Pro Takt des Bereichs die aktive Take-ID (Länge outBar − inBar). */
  comp: (string | null)[];
}

export interface TakeLaneState {
  punch: (PunchRange & { enabled: boolean });
  lanes: TakeLane[];
}

export const DEFAULT_TAKE_LANE_STATE: TakeLaneState = {
  punch: { enabled: false, inBar: 1, outBar: 5 },
  lanes: [],
};

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const str = (v: unknown, max = 128): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

export function sanitizePunchRange(raw: unknown): PunchRange | null {
  if (!raw || typeof raw !== 'object') return null;
  const { inBar, outBar } = raw as { inBar?: unknown; outBar?: unknown };
  if (!isInt(inBar) || !isInt(outBar)) return null;
  if (inBar < 1 || outBar <= inBar || outBar - inBar > MAX_PUNCH_BARS) return null;
  return { inBar, outBar };
}

export const laneIdOf = (r: PunchRange): string => `bars-${r.inBar}-${r.outBar}`;

function sanitizeTake(raw: unknown): LaneTake | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const range = sanitizePunchRange(t);
  const id = str(t.id);
  const sampleId = str(t.sampleId, 256);
  const owner = str(t.owner);
  const created = str(t.created, 64);
  if (!range || !id || !sampleId || !owner || !created) return null;
  return { id, sampleId, owner, created, ...range };
}

function sanitizeLane(raw: unknown): TakeLane | null {
  if (!raw || typeof raw !== 'object') return null;
  const l = raw as Record<string, unknown>;
  const range = sanitizePunchRange(l);
  if (!range) return null;
  const seen = new Set<string>();
  const takes = (Array.isArray(l.takes) ? l.takes : [])
    .map(sanitizeTake)
    .filter((t): t is LaneTake => !!t && t.inBar === range.inBar && t.outBar === range.outBar && !seen.has(t.id) && !!seen.add(t.id))
    .slice(0, MAX_TAKES_PER_LANE);
  const bars = range.outBar - range.inBar;
  const rawComp = Array.isArray(l.comp) ? l.comp : [];
  const comp = Array.from({ length: bars }, (_, i) => {
    const v = rawComp[i];
    return typeof v === 'string' && seen.has(v) ? v : null;
  });
  return { id: laneIdOf(range), ...range, takes, comp };
}

/** Session-Stand → gültiger Zustand (alles Unbekannte fällt weg). */
export function sanitizeTakeLaneState(raw: unknown): TakeLaneState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { punch?: unknown; lanes?: unknown };
  const p = r.punch as { enabled?: unknown } | undefined;
  const range = sanitizePunchRange(p) ?? DEFAULT_TAKE_LANE_STATE.punch;
  const ids = new Set<string>();
  const lanes = (Array.isArray(r.lanes) ? r.lanes : [])
    .map(sanitizeLane)
    .filter((l): l is TakeLane => !!l && !ids.has(l.id) && !!ids.add(l.id))
    .slice(0, MAX_LANES);
  return { punch: { enabled: p?.enabled === true, inBar: range.inBar, outBar: range.outBar }, lanes };
}

/**
 * Punch-Fenster im dekodierten Take. Der Take beginnt bei `startFrame`
 * (Kontextframes); `downbeatFrame` ist die gemeldete Eins von `inBar`.
 * Ergebnis in Take-Frames: [start, end).
 */
export function punchFrames(opts: {
  range: PunchRange;
  downbeatFrame: number;
  startFrame: number;
  bpm: number;
  timeSignature: unknown;
  contextRate: number;
  takeRate?: number;
  /**
   * TODO 2.6 I4-Rest: Länge des Bereichs in Sekunden über die Tempo-Map
   * (ab der Eins von `inBar`); fehlt → (out − in) Takte bei `bpm`/Taktart.
   */
  rangeSeconds?: number | null;
}): { start: number; end: number } | null {
  const { range, downbeatFrame, startFrame, bpm, contextRate } = opts;
  const takeRate = opts.takeRate ?? contextRate;
  if (![downbeatFrame, startFrame, bpm, contextRate, takeRate].every(Number.isFinite)) return null;
  if (bpm <= 0 || contextRate <= 0 || takeRate <= 0 || !sanitizePunchRange(range)) return null;
  const lead = Math.max(0, downbeatFrame - startFrame);
  const start = Math.round((lead * takeRate) / contextRate);
  const len = typeof opts.rangeSeconds === 'number' && Number.isFinite(opts.rangeSeconds) && opts.rangeSeconds > 0
    ? Math.round(opts.rangeSeconds * takeRate)
    : Math.round((range.outBar - range.inBar) * barLengthFrames(bpm, opts.timeSignature, takeRate));
  return { start, end: start + len };
}

/** Schneidet [start, end) aus (Kopie); fehlende Frames am Ende werden Stille. */
export function cutFrames(channels: readonly Float32Array[], start: number, end: number): Float32Array[] {
  const len = Math.max(0, end - start);
  return channels.map((ch) => {
    const out = new Float32Array(len);
    out.set(ch.subarray(Math.min(start, ch.length), Math.min(end, ch.length)));
    return out;
  });
}

/** Nur der aktuelle Halter darf Lanes/Comp ändern. */
export const canEditLanes = (userId: string | null | undefined, holderId: string | null | undefined): boolean =>
  !!userId && userId === holderId;

/** Neuen Take in seine Lane einhängen (Lane wird bei Bedarf angelegt). Nicht-Halter: null. */
export function addTakeToLane(state: TakeLaneState, take: LaneTake, userId: string, holderId: string | null): TakeLaneState | null {
  if (!canEditLanes(userId, holderId) || take.owner !== userId) return null;
  const range = sanitizePunchRange(take);
  if (!range) return null;
  const id = laneIdOf(range);
  const existing = state.lanes.find((l) => l.id === id);
  const bars = range.outBar - range.inBar;
  const lane: TakeLane = existing
    ? { ...existing, takes: [...existing.takes.filter((t) => t.id !== take.id), take].slice(-MAX_TAKES_PER_LANE) }
    : { id, ...range, takes: [take], comp: Array.from({ length: bars }, () => take.id) };
  const lanes = existing ? state.lanes.map((l) => (l.id === id ? lane : l)) : [...state.lanes, lane].slice(-MAX_LANES);
  return { ...state, lanes };
}

/** Comp-Auswahl für einen Takt (Index relativ zu inBar). Nicht-Halter/ungültig: null. */
export function setCompSegment(
  state: TakeLaneState, laneId: string, barIndex: number, takeId: string | null, userId: string, holderId: string | null,
): TakeLaneState | null {
  if (!canEditLanes(userId, holderId)) return null;
  const lane = state.lanes.find((l) => l.id === laneId);
  if (!lane || !isInt(barIndex) || barIndex < 0 || barIndex >= lane.comp.length) return null;
  if (takeId !== null && !lane.takes.some((t) => t.id === takeId)) return null;
  const comp = lane.comp.slice();
  comp[barIndex] = takeId;
  return { ...state, lanes: state.lanes.map((l) => (l.id === laneId ? { ...l, comp } : l)) };
}

/**
 * Comp rendern: neue Kanäle aus den gewählten Takt-Segmenten. Alle Takes sind
 * auf die Eins von `inBar` ausgerichtet. An jeder Grenze, an der die Quelle
 * wechselt, eine Equal-Power-Überblendung (cos/sin) von `crossfadeMs`,
 * zentriert auf die Grenze. `null`-Segmente sind Stille. Originale bleiben
 * unverändert (nur gelesen).
 */
export function renderComp(opts: {
  comp: readonly (string | null)[];
  takes: ReadonlyMap<string, readonly Float32Array[]>;
  barFrames: number;
  sampleRate: number;
  channels?: number;
  crossfadeMs?: number;
}): Float32Array[] {
  const { comp, takes, sampleRate } = opts;
  const barFrames = Math.max(1, Math.round(opts.barFrames));
  const nCh = opts.channels ?? 2;
  const total = comp.length * barFrames;
  const out = Array.from({ length: nCh }, () => new Float32Array(total));
  const sample = (id: string | null, ch: number, i: number): number => {
    if (id === null || i < 0) return 0;
    const src = takes.get(id);
    if (!src || src.length === 0) return 0;
    const c = src[Math.min(ch, src.length - 1)];
    return i < c.length ? c[i] : 0;
  };
  for (let ch = 0; ch < nCh; ch++) {
    const o = out[ch];
    for (let s = 0; s < comp.length; s++) {
      const base = s * barFrames;
      for (let i = 0; i < barFrames; i++) o[base + i] = sample(comp[s], ch, base + i);
    }
  }
  const half = Math.max(0, Math.floor(((opts.crossfadeMs ?? COMP_CROSSFADE_MS) / 1000) * sampleRate / 2));
  if (half === 0) return out;
  const len = 2 * half;
  for (let s = 1; s < comp.length; s++) {
    const a = comp[s - 1];
    const b = comp[s];
    if (a === b) continue;
    const border = s * barFrames;
    for (let ch = 0; ch < nCh; ch++) {
      const o = out[ch];
      for (let k = 0; k < len; k++) {
        const i = border - half + k;
        if (i < 0 || i >= total) continue;
        const t = (k + 0.5) / len;
        o[i] = sample(a, ch, i) * Math.cos((t * Math.PI) / 2) + sample(b, ch, i) * Math.sin((t * Math.PI) / 2);
      }
    }
  }
  return out;
}
