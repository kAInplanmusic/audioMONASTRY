/**
 * recordMONK · Punch-in/Punch-out, Take-Lanes und Comping (TODO J2)
 * ================================================================
 * Reine Hilfsfunktionen (kein AudioContext, kein React), direkt testbar.
 *
 * Punch: Der Halter wählt einen Taktbereich [inBar, outBar) auf der
 * ABSOLUTEN Transport-Taktposition (Takt 1 = erster Step 0 nach Start,
 * Taktlängen über die Tempo-Map). Der Recorder läuft ab dem Klick (Pre-Roll =
 * alles vor Punch-in), stoppt automatisch auf die Audio-Thread-Meldung am
 * Punch-out-Frame und wird frame-genau auf [in, out) geschnitten.
 *
 * Lanes: Takes desselben Bereichs bilden eine Lane (Metadaten im
 * Session-Plugin-Stand von `record`). Die Lane hält alle Takes
 * nicht destruktiv; das PCM liegt in der Bibliothek (Server).
 *
 * Comp: pro Takt eine gewählte Take-ID; `renderComp` baut daraus einen neuen
 * Take mit kurzen Equal-Power-Überblendungen an den Wechselgrenzen. Die
 * Originale werden nur gelesen.
 */
import { barStartSeconds, tempoSegments, type TempoChange } from '../audio/live/meter';
import { runToEnd } from '../../utils/analysisThrottle';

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
 * Punch-Grenzen als hörbare Kontext-Frames aus der ABSOLUTEN Transport-
 * Taktposition: Takt 1 = `transportStartFrame` (hörbarer Frame des ersten
 * Step 0), Taktlängen über die Tempo-Map (I4). Unabhängig vom Vorzähler.
 */
export function punchContextFrames(opts: {
  range: PunchRange;
  transportStartFrame: number;
  bpm: number;
  timeSignature: unknown;
  tempoMap?: readonly TempoChange[] | null;
  sampleRate: number;
}): { inFrame: number; outFrame: number } | null {
  const { range, transportStartFrame, bpm, sampleRate } = opts;
  if (![transportStartFrame, bpm, sampleRate].every(Number.isFinite) || bpm <= 0 || sampleRate <= 0) return null;
  if (!sanitizePunchRange(range)) return null;
  const segs = tempoSegments(opts.tempoMap ?? [], bpm, opts.timeSignature);
  return {
    inFrame: transportStartFrame + Math.round(barStartSeconds(range.inBar, segs) * sampleRate),
    outFrame: transportStartFrame + Math.round(barStartSeconds(range.outBar, segs) * sampleRate),
  };
}

/** Taktgrenzen des Bereichs in Frames ab `inBar` (Länge = Takte + 1), mit Tempo-Map. */
export function punchBarBounds(opts: {
  range: PunchRange;
  bpm: number;
  timeSignature: unknown;
  tempoMap?: readonly TempoChange[] | null;
  sampleRate: number;
}): number[] {
  const segs = tempoSegments(opts.tempoMap ?? [], opts.bpm, opts.timeSignature);
  const t0 = barStartSeconds(opts.range.inBar, segs);
  const out: number[] = [];
  for (let b = opts.range.inBar; b <= opts.range.outBar; b++) out.push(Math.round((barStartSeconds(b, segs) - t0) * opts.sampleRate));
  return out;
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
 * auf den Anfang von `inBar` ausgerichtet. Taktgrenzen aus `barBounds`
 * (Tempo-Map, Länge = Takte + 1) oder konstant `barFrames`. An jeder Grenze,
 * an der die Quelle wechselt, eine Equal-Power-Überblendung (cos/sin) von
 * `crossfadeMs`, zentriert auf die Grenze. `null`-Segmente sind Stille.
 * Originale bleiben unverändert (nur gelesen).
 */
export interface RenderCompOptions {
  comp: readonly (string | null)[];
  takes: ReadonlyMap<string, readonly Float32Array[]>;
  barFrames: number;
  barBounds?: readonly number[];
  sampleRate: number;
  channels?: number;
  crossfadeMs?: number;
}

/** Stückweise (Generator, `yield` je `chunkFrames`) – für `throttleAnalysis`. */
export function* renderCompChunks(opts: RenderCompOptions, chunkFrames = 32768): Generator<void, Float32Array[], void> {
  const { comp, takes, sampleRate } = opts;
  const barFrames = Math.max(1, Math.round(opts.barFrames));
  const bounds = opts.barBounds && opts.barBounds.length === comp.length + 1
    ? opts.barBounds.map((b) => Math.max(0, Math.round(b)))
    : Array.from({ length: comp.length + 1 }, (_, i) => i * barFrames);
  const nCh = opts.channels ?? 2;
  const total = bounds[comp.length];
  const out = Array.from({ length: nCh }, () => new Float32Array(total));
  const srcOf = (id: string | null, ch: number): Float32Array | null => {
    if (id === null) return null;
    const src = takes.get(id);
    return src && src.length > 0 ? src[Math.min(ch, src.length - 1)] : null;
  };
  const step = Math.max(1, Math.floor(chunkFrames));
  let budget = step;
  for (let s = 0; s < comp.length; s++) {
    for (let ch = 0; ch < nCh; ch++) {
      const c = srcOf(comp[s], ch);
      if (!c) continue;
      const a = bounds[s];
      const b = Math.min(bounds[s + 1], c.length);
      if (b > a) out[ch].set(c.subarray(a, b), a);
    }
    budget -= bounds[s + 1] - bounds[s];
    if (budget <= 0) { budget = step; yield; }
  }
  const half = Math.max(0, Math.floor(((opts.crossfadeMs ?? COMP_CROSSFADE_MS) / 1000) * sampleRate / 2));
  if (half === 0) return out;
  const len = 2 * half;
  const at = (c: Float32Array | null, i: number): number => (c && i >= 0 && i < c.length ? c[i] : 0);
  for (let s = 1; s < comp.length; s++) {
    const a = comp[s - 1];
    const b = comp[s];
    if (a === b) continue;
    const border = bounds[s];
    for (let ch = 0; ch < nCh; ch++) {
      const o = out[ch];
      const ca = srcOf(a, ch);
      const cb = srcOf(b, ch);
      for (let k = 0; k < len; k++) {
        const i = border - half + k;
        if (i < 0 || i >= total) continue;
        const t = (k + 0.5) / len;
        o[i] = at(ca, i) * Math.cos((t * Math.PI) / 2) + at(cb, i) * Math.sin((t * Math.PI) / 2);
      }
    }
    budget -= len;
    if (budget <= 0) { budget = step; yield; }
  }
  return out;
}

/** Synchron (Tests/Referenz): gleiche Ausgabe wie `renderCompChunks`. */
export function renderComp(opts: RenderCompOptions): Float32Array[] {
  return runToEnd(renderCompChunks(opts));
}
