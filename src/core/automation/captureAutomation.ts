/**
 * audioMONASTRY · Capture Automation (TODO J4)
 * ============================================
 * Reglerbewegungen des Halters werden ohne Aufnahme mitgeschnitten und können
 * nachträglich als Automations-Lane übernommen werden.
 *
 * - Quelle: die ohnehin angenommenen Session-Settings-Schreibvorgänge
 *   (`plugin-settings`). Kein neuer Audio- oder Sample-Pfad, nichts in
 *   `process()`; Arbeit fällt nur pro angenommenem Schreibvorgang an.
 * - Ablage: serverseitig, je Session (Laufzeit) und Plugin ein fester Ring
 *   (`CAPTURE_RING_CAPACITY` Einträge) plus Zeitfenster (`CAPTURE_WINDOW_MS`,
 *   5 min). Nichts auf dem Gerät, keine Persistenz (flüchtig wie Undo).
 * - Zeitbasis: Transportzeit in 16teln aus der gemeinsamen Transport-Phase
 *   (`mixer`-Settings, Bereich `clock`, `sharedTransportClock.ts`), d. h.
 *   Takt/Zählzeit aus der Projekt-Taktart (`stepToBarCount`, 4/4: Step / 16
 *   bzw. Step / 4). Bewegungen bei stehendem
 *   Transport haben keine Transportzeit und werden nicht erfasst.
 * - Ausdünnung: Ramer–Douglas–Peucker auf (Zeit, Wert) mit **vertikalem**
 *   Abstand (Zeit und Wert haben verschiedene Einheiten). Toleranz:
 *   `CAPTURE_RDP_TOLERANCE` = 0,5 % der Wertespanne der Lane; ein Punkt
 *   bleibt, wenn die lineare Interpolation seiner Nachbarn ihn um mehr als
 *   diese Toleranz verfehlt. Erster und letzter Punkt bleiben immer.
 *
 * - Wiedergabe-Schreibvorgänge: die Automations-Wiedergabe des Halters
 *   (`automationPlayback.ts`) meldet je Schreibvorgang die von ihr gesetzten
 *   Werte (`automatedValues`, Pfad → Wert). Blätter mit genau diesem Wert sind
 *   keine Reglerbewegung und werden nicht erfasst (sonst Rückkopplung beim
 *   erneuten Übernehmen). Die Angabe dient NUR diesem Ausschluss, nie der
 *   Berechtigung: Halter/Delegation prüft der Server unabhängig davon. Ein
 *   falsch gesetztes Feld kann höchstens eigene Bewegungen aus dem eigenen
 *   Capture-Ring fernhalten.
 * - Lane-Zeit: musikalisch in 16teln (`timeBase: 'step'`), nicht Sekunden;
 *   ein Tempowechsel hält die Automation auf dem Raster.
 *
 * Reines Modul ohne Socket-/DOM-Zugriff; die Halterprüfung erfolgt im
 * Aufrufer (`server/realtime.ts`) über den vorhandenen Lock (`lockOwner`).
 */
import { sixteenthToBarCount, stepToBarCount, tempoSegments, type TempoChange } from '../audio/live/meter';
import { AutomationTimeline, type AutomationLane } from '../audio/state/automationTimeline';
import { SHARED_CLOCK_SECTION, sharedClockPosition, type SharedClockMeter, type SharedClockState } from '../audio/live/sharedTransportClock';

export const CAPTURE_WINDOW_MS = 5 * 60_000;
export const CAPTURE_RING_CAPACITY = 4096;
export const CAPTURE_MAX_PLUGINS = 32;
export const CAPTURE_MAX_LEAVES_PER_WRITE = 64;
export const CAPTURE_MAX_DEPTH = 4;
/** Höchste per Index adressierbare Listenlänge (Pult-Kanalzüge: 8). */
export const AUTOMATION_MAX_ARRAY_ITEMS = 16;
export const CAPTURE_RDP_TOLERANCE = 0.005;
/** 16tel je Viertel; Takt-/Zählzeitrechnung über die Projekt-Taktart in `meter.ts`. */
export const STEPS_PER_BEAT = 4;
/** 16tel je 4/4-Takt (nur Bezugsgröße; Takte rechnet `meter.ts`). */
export const STEPS_PER_BAR = 16;

export const CAPTURE_MAX_AUTOMATED_VALUES = 64;

/** Wiedergabe-Werte eines Schreibvorgangs (Pfad → Wert); nur Capture-Ausschluss. */
export type AutomatedValues = Readonly<Record<string, number>>;

/** Ungeprüfte Client-Angabe begrenzen; Ungültiges fällt weg. */
export function sanitizeAutomatedValues(raw: unknown): AutomatedValues | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  let n = 0;
  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= CAPTURE_MAX_AUTOMATED_VALUES) break;
    if (!path || path.length > 200 || typeof value !== 'number' || !Number.isFinite(value)) continue;
    out[path] = value; n += 1;
  }
  return n > 0 ? out : null;
}

const AUTOMATED_EPS = 1e-9;
const isAutomatedLeaf = (automated: AutomatedValues | null | undefined, path: string, value: number): boolean =>
  !!automated && Object.hasOwn(automated, path) && Math.abs(automated[path] - value) <= AUTOMATED_EPS;

export interface CapturedMove {
  serverMs: number;
  /** Absolute 16tel-Position der gemeinsamen Transport-Phase. */
  step: number;
  userId: string;
  path: string;
  value: number;
}

/** Bar/Beat (1-basiert, 4/4) einer 16tel-Position. */
export function stepToBarBeat(step: number, timeSignature?: unknown, tempoMap?: readonly TempoChange[] | null): { bar: number; beat: number } {
  // TODO 2.6 I4: Taktartwechsel der Tempo-Map (leer = bisherige Rechnung).
  if (tempoMap && tempoMap.length > 0) return sixteenthToBarCount(step, tempoSegments(tempoMap, 120, timeSignature));
  return stepToBarCount(step, timeSignature);
}

/** Numerische Blätter, die sich zwischen `before` und `after` geändert haben. */
export function diffNumericLeaves(before: unknown, after: unknown): Array<{ path: string; value: number }> {
  const out: Array<{ path: string; value: number }> = [];
  const walk = (a: unknown, b: unknown, path: string, depth: number): void => {
    if (out.length >= CAPTURE_MAX_LEAVES_PER_WRITE) return;
    if (typeof b === 'number') {
      if (Number.isFinite(b) && a !== b && path) out.push({ path, value: b });
      return;
    }
    if (!b || typeof b !== 'object' || depth >= CAPTURE_MAX_DEPTH) return;
    if (Array.isArray(b)) {
      // Kurze Listen (Pult-Kanalzüge) per Index adressieren: `desk.channels.3.fader`.
      if (b.length > AUTOMATION_MAX_ARRAY_ITEMS) return;
      const prevArr = Array.isArray(a) ? a : [];
      for (let i = 0; i < b.length; i += 1) walk(prevArr[i], b[i], path ? `${path}.${i}` : String(i), depth + 1);
      return;
    }
    const prev = a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
    for (const key of Object.keys(b as Record<string, unknown>)) {
      if (key.includes('::') || key.includes('.')) continue;
      walk(prev[key], (b as Record<string, unknown>)[key], path ? `${path}.${key}` : key, depth + 1);
    }
  };
  walk(before, after, '', 0);
  return out;
}

class MoveRing {
  private readonly slots: CapturedMove[] = [];
  private head = 0;
  constructor(private readonly capacity: number) {}
  push(move: CapturedMove): void {
    if (this.slots.length < this.capacity) { this.slots.push(move); return; }
    this.slots[this.head] = move;
    this.head = (this.head + 1) % this.capacity;
  }
  /** Chronologisch, ohne Einträge älter als `minServerMs`. */
  list(minServerMs: number): CapturedMove[] {
    const n = this.slots.length;
    const out: CapturedMove[] = [];
    for (let i = 0; i < n; i += 1) {
      const m = this.slots[(this.head + i) % n];
      if (m.serverMs >= minServerMs) out.push(m);
    }
    return out;
  }
  get size(): number { return this.slots.length; }
}

export interface CaptureStoreOptions { capacity?: number; windowMs?: number; maxPlugins?: number }

/** Flüchtiger Capture-Speicher einer Session (je Plugin ein Ring). */
export class ParameterCaptureStore {
  private readonly rings = new Map<string, MoveRing>();
  private readonly capacity: number;
  private readonly windowMs: number;
  private readonly maxPlugins: number;

  constructor(options: CaptureStoreOptions = {}) {
    this.capacity = Math.max(1, Math.floor(options.capacity ?? CAPTURE_RING_CAPACITY));
    this.windowMs = Math.max(1, options.windowMs ?? CAPTURE_WINDOW_MS);
    this.maxPlugins = Math.max(1, options.maxPlugins ?? CAPTURE_MAX_PLUGINS);
  }

  /**
   * Erfasst die geänderten numerischen Parameter eines angenommenen
   * Schreibvorgangs. Der Aufrufer stellt sicher, dass `userId` der menschliche
   * Halter ist. Rückgabe: Anzahl erfasster Bewegungen.
   */
  record(pluginId: string, userId: string, before: unknown, after: unknown, serverMs: number, clock: SharedClockState | null, automated?: AutomatedValues | null, meter?: SharedClockMeter): number {
    if (!pluginId || !userId || !clock || !clock.playing || !Number.isFinite(serverMs)) return 0;
    // Die Transport-Phase selbst (mixer/clock) ist keine Reglerbewegung,
    // ebenso Werte, die die Automations-Wiedergabe geschrieben hat.
    const leaves = diffNumericLeaves(before, after).filter((leaf) => !(pluginId === 'mixer' && leaf.path.startsWith(`${SHARED_CLOCK_SECTION}.`))
      && !isAutomatedLeaf(automated, leaf.path, leaf.value));
    if (leaves.length === 0) return 0;
    let ring = this.rings.get(pluginId);
    if (!ring) {
      if (this.rings.size >= this.maxPlugins) return 0;
      ring = new MoveRing(this.capacity);
      this.rings.set(pluginId, ring);
    }
    const step = sharedClockPosition(clock, serverMs, meter);
    for (const leaf of leaves) ring.push({ serverMs, step, userId, path: leaf.path, value: leaf.value });
    return leaves.length;
  }

  moves(pluginId: string, nowMs: number): CapturedMove[] {
    return this.rings.get(pluginId)?.list(nowMs - this.windowMs) ?? [];
  }

  size(pluginId: string): number { return this.rings.get(pluginId)?.size ?? 0; }
  pluginCount(): number { return this.rings.size; }
  clear(): void { this.rings.clear(); }
}

/** RDP mit vertikalem Abstand; behält erste/letzte Punkte. */
export function thinPoints(points: ReadonlyArray<{ timeSec: number; value: number }>, tolerance: number): Array<{ timeSec: number; value: number }> {
  if (points.length <= 2) return points.map((p) => ({ ...p }));
  const keep = new Uint8Array(points.length);
  keep[0] = 1; keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const pa = points[a]; const pb = points[b];
    const span = pb.timeSec - pa.timeSec;
    let maxD = -1; let idx = -1;
    for (let i = a + 1; i < b; i += 1) {
      const t = span > 0 ? (points[i].timeSec - pa.timeSec) / span : 0;
      const d = Math.abs(points[i].value - (pa.value + (pb.value - pa.value) * t));
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (idx >= 0 && maxD > tolerance) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return points.filter((_, i) => keep[i] === 1).map((p) => ({ ...p }));
}

export interface CaptureCommitRequest {
  pluginId: string;
  path: string;
  /** Bereich in absoluten 16teln (inklusive). */
  fromStep: number;
  toStep: number;
  bpm: number;
  /** TODO 2.6 I3: Projekt-Taktart aus dem Session-Stand (Server), fehlt → 4/4. */
  timeSignature?: unknown;
  /** TODO 2.6 I4: Tempo-Map aus dem Session-Stand (Server), fehlt → keine Wechsel. */
  tempoMap?: readonly TempoChange[] | null;
  min?: number;
  max?: number;
}

export interface CapturedLane {
  /** Punktzeiten und Länge in 16teln (Feldname `timeSec` aus `AutomationLane`). */
  lane: AutomationLane;
  timeBase: 'step';
  /** Tempo bei der Übernahme (nur Information). */
  bpm: number;
  /** Absolute 16tel-Position, die Lane-Zeit 0 entspricht. */
  startStep: number;
  start: { bar: number; beat: number };
  rawPoints: number;
}

/**
 * Wandelt die Bewegungen eines Parameters im Bereich in eine Lane des
 * bestehenden Automationssystems (`AutomationTimeline`). Lane-Zeit 0 =
 * `fromStep`; Zeiteinheit ist das 16tel (musikalisch, `timeBase: 'step'`):
 * die Lane bleibt bei Tempowechseln auf dem Raster.
 */
export function movesToLane(moves: readonly CapturedMove[], req: CaptureCommitRequest): CapturedLane | null {
  const from = Math.min(req.fromStep, req.toStep);
  const to = Math.max(req.fromStep, req.toStep);
  const sel = moves.filter((m) => m.path === req.path && m.step >= from && m.step <= to);
  if (sel.length === 0) return null;
  sel.sort((x, y) => x.step - y.step || x.serverMs - y.serverMs);
  const raw = sel.map((m) => ({ timeSec: m.step - from, value: m.value }));
  let lo = Infinity; let hi = -Infinity;
  for (const p of raw) { lo = Math.min(lo, p.value); hi = Math.max(hi, p.value); }
  const min = Number.isFinite(req.min) ? (req.min as number) : lo;
  const max = Number.isFinite(req.max) ? (req.max as number) : (hi > lo ? hi : lo + 1);
  const thinned = thinPoints(raw, CAPTURE_RDP_TOLERANCE * Math.max(1e-9, max - min));
  const timeline = new AutomationTimeline();
  const id = timeline.createLane(req.pluginId, req.path, { min, max, defaultValue: thinned[0].value });
  timeline.addPoints(id, thinned);
  timeline.setLength(id, to - from);
  return { lane: timeline.getLane(id)!, timeBase: 'step', bpm: req.bpm, startStep: from, start: stepToBarBeat(from, req.timeSignature, req.tempoMap), rawPoints: raw.length };
}

/** Übernimmt eine erfasste Lane in eine bestehende Timeline (Client-Seite). */
export function importCapturedLane(timeline: AutomationTimeline, lane: AutomationLane): string {
  const id = timeline.createLane(lane.nodeId, lane.parameterId, { min: lane.min, max: lane.max, defaultValue: lane.defaultValue });
  timeline.setRange(id, lane.min, lane.max, lane.defaultValue);
  timeline.clearPoints(id);
  timeline.addPoints(id, lane.points);
  timeline.setLength(id, lane.lengthSec);
  return id;
}

/**
 * Halterprüfung für das Erfassen: nur der menschliche Lock-Halter, keine
 * KI-Delegation (deren Schritte sind keine Reglerbewegungen des Nutzers).
 */
export function captureHolderWrite(
  store: ParameterCaptureStore,
  args: { pluginId: string; userId: string; lockOwner: string | null; delegated: boolean; before: unknown; after: unknown; serverMs: number; clock: SharedClockState | null; automated?: AutomatedValues | null; meter?: SharedClockMeter },
): number {
  if (args.delegated || !args.lockOwner || args.lockOwner !== args.userId) return 0;
  return store.record(args.pluginId, args.userId, args.before, args.after, args.serverMs, args.clock, args.automated, args.meter);
}

/** „Automation übernehmen“: nur der aktuelle Halter des Plugins. */
export function commitCapturedAutomation(
  store: ParameterCaptureStore,
  args: { userId: string; lockOwner: string | null; nowMs: number; request: CaptureCommitRequest },
): { ok: true; result: CapturedLane } | { ok: false; reason: 'not-owner' | 'invalid' | 'empty' } {
  const r = args.request;
  if (!args.lockOwner || args.lockOwner !== args.userId) return { ok: false, reason: 'not-owner' };
  if (!r.pluginId || !r.path || ![r.fromStep, r.toStep, r.bpm].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return { ok: false, reason: 'invalid' };
  }
  // Nur eigene Bewegungen dieses Halters übernehmen.
  const moves = store.moves(r.pluginId, args.nowMs).filter((m) => m.userId === args.userId);
  const result = movesToLane(moves, r);
  return result ? { ok: true, result } : { ok: false, reason: 'empty' };
}
