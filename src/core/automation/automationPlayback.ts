/**
 * audioMONASTRY · Wiedergabe gespeicherter Automations-Lanes
 * ==========================================================
 * Während der gemeinsame Transport läuft (mixerMONK-Bereich `clock`,
 * `sharedTransportClock`), bestimmt jede aktive Lane eines Plugins den Wert
 * ihres Parameters an der aktuellen Transportposition.
 *
 * Genau EINE Stelle wertet aus und schreibt: der Client, der das Plugin hält
 * bzw. dessen gültige KI-Delegation besitzt (`isWriter`, dieselbe Prüfung wie
 * `writePluginSettings`; der Server prüft Halter/Generation erneut). Alle
 * anderen Geräte und Backend-Main bekommen den Wert über den normalen
 * Plugin-Stand. Nie in `process()`: Steuerrate per Timer.
 *
 * - Auswertung/lokale Anwendung mit `tickMs` (Standard 20 ms = 50 Hz), Glättung
 *   über einen Einpol-Tiefpass (`smoothingMs`).
 * - Session-Schreiben zusammengefasst höchstens alle `sendIntervalMs`
 *   (Standard 100 ms) und nur bei Wertänderung.
 * - „Touch“: bewegt der Halter den Parameter selbst (Wert weicht vom zuletzt
 *   geschriebenen ab), schweigt die Lane bis zum nächsten Transportstart.
 * - Transport gestoppt → keine Schreibvorgänge.
 * - Lane-Zeit musikalisch (`laneTimeAt`): Step-Lanes in 16teln, Alt-Lanes in
 *   Sekunden beim gespeicherten bzw. (ohne) aktuellen Tempo.
 * - Jeder Schreibvorgang trägt die gesetzten Werte (`automated`), damit der
 *   Server-Capture-Ring sie nicht als Halterbewegung erfasst.
 *
 * Reines Modul ohne DOM/Socket, testbar.
 */
import { sharedClockPosition, type SharedClockMeter, type SharedClockState } from '../audio/live/sharedTransportClock';
import { AUTOMATION_MAX_ARRAY_ITEMS } from './captureAutomation';
import { AUTOMATION_SECTION, laneTimeAt, playbackMeta, timelineFromSettings } from './automationSession';

export { AUTOMATION_MAX_ARRAY_ITEMS };
export const AUTOMATION_TICK_MS = 20;
export const AUTOMATION_SEND_INTERVAL_MS = 100;
export const AUTOMATION_SMOOTHING_MS = 30;

type Settings = Record<string, unknown>;

export interface AutomationPlaybackDeps {
  readClock(): SharedClockState | null;
  serverNowMs(): number;
  /** TODO 2.6 I4: Tempo-Map + Taktart der Session (fehlt = konstantes Tempo). */
  readMeter?(): SharedClockMeter | null;
  pluginIds(): readonly string[];
  readSettings(pluginId: string): Settings | null;
  /** Halter oder gültige Delegation dieses Clients. */
  isWriter(pluginId: string): boolean;
  /** Lokal anwenden (Terminal/Audio des Halters), kein Netz. */
  applyLocal(pluginId: string, settings: Settings, automated: Record<string, number>): void;
  /** Session-Stand schreiben (wird ratenbegrenzt aufgerufen). */
  send(pluginId: string, settings: Settings): void;
}

export interface AutomationPlaybackOptions {
  sendIntervalMs?: number;
  smoothingMs?: number;
}

const EPS = 1e-6;
const isObj = (v: unknown): v is Settings => !!v && typeof v === 'object' && !Array.isArray(v);

const INDEX_RE = /^(0|[1-9]\d?)$/;

/**
 * Listen-Element per Index-Segment (`desk.channels.3.fader`). Nur kurze Listen
 * (≤ `AUTOMATION_MAX_ARRAY_ITEMS`) und vorhandene Elemente; der gespeicherte
 * Stand behält seine Form (Liste bleibt Liste).
 */
const childOf = (cur: unknown, key: string): unknown => {
  if (Array.isArray(cur)) {
    if (cur.length > AUTOMATION_MAX_ARRAY_ITEMS || !INDEX_RE.test(key)) return undefined;
    return cur[Number(key)];
  }
  return isObj(cur) ? cur[key] : undefined;
};

export function readPath(settings: unknown, path: string): number | null {
  let cur: unknown = settings;
  for (const key of path.split('.')) {
    cur = childOf(cur, key);
    if (cur === undefined) return null;
  }
  return typeof cur === 'number' && Number.isFinite(cur) ? cur : null;
}

/** Kopie mit neuem Zahlenwert; nur bestehende Zahlenblätter werden ersetzt (auch in kurzen Listen). */
export function writePath(settings: Settings, path: string, value: number): Settings | null {
  const keys = path.split('.');
  if (readPath(settings, path) === null) return null;
  const root: Settings = { ...settings };
  let cur: Settings | unknown[] = root;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const child = childOf(cur, keys[i]);
    const copy: Settings | unknown[] = Array.isArray(child) ? child.slice() : { ...(child as Settings) };
    if (Array.isArray(cur)) cur[Number(keys[i])] = copy; else cur[keys[i]] = copy;
    cur = copy;
  }
  const last = keys[keys.length - 1];
  if (Array.isArray(cur)) cur[Number(last)] = value; else cur[last] = value;
  return root;
}

interface LaneRun { written: number | null; smoothed: number | null; touched: boolean }

export class AutomationPlaybackEngine {
  private readonly runs = new Map<string, LaneRun>();
  private lastPlaying = false;
  private lastEpoch: number | null = null;
  private lastTickMs: number | null = null;
  private readonly lastSendMs = new Map<string, number>();
  private readonly dirty = new Map<string, Settings>();
  private readonly sendIntervalMs: number;
  private readonly smoothingMs: number;

  constructor(private readonly deps: AutomationPlaybackDeps, opts: AutomationPlaybackOptions = {}) {
    this.sendIntervalMs = opts.sendIntervalMs ?? AUTOMATION_SEND_INTERVAL_MS;
    this.smoothingMs = opts.smoothingMs ?? AUTOMATION_SMOOTHING_MS;
  }

  /** Ein Steuerschritt; `nowMs` = lokale monotone Zeit (für Glättung/Rate). */
  tick(nowMs: number): void {
    const clock = this.deps.readClock();
    const playing = !!clock?.playing;
    const started = playing && (!this.lastPlaying || clock!.epoch !== this.lastEpoch);
    this.lastPlaying = playing;
    this.lastEpoch = clock?.epoch ?? null;
    if (!playing || !clock) {
      this.dirty.clear();
      this.lastTickMs = null;
      return;
    }
    // Neuer Transportstart: Touch-Sperren aufheben, Glättung neu einrasten.
    if (started) this.runs.clear();
    const dt = this.lastTickMs === null ? Infinity : Math.max(0, nowMs - this.lastTickMs);
    this.lastTickMs = nowMs;
    const alpha = this.smoothingMs <= 0 ? 1 : 1 - Math.exp(-dt / this.smoothingMs);
    const step = sharedClockPosition(clock, this.deps.serverNowMs(), this.deps.readMeter?.() ?? undefined);

    for (const pluginId of this.deps.pluginIds()) {
      if (!this.deps.isWriter(pluginId)) { this.dropPlugin(pluginId); continue; }
      const settings = this.deps.readSettings(pluginId);
      if (!settings || !isObj(settings[AUTOMATION_SECTION])) continue;
      const timeline = timelineFromSettings(settings);
      const meta = playbackMeta(settings);
      let next: Settings = settings;
      let changed = false;
      const automated: Record<string, number> = {};
      for (const lane of timeline.listLanes()) {
        const m = meta[lane.id] ?? { enabled: true, startStep: 0 };
        if (!m.enabled) continue;
        const key = `${pluginId}\u0000${lane.id}`;
        const run = this.runs.get(key) ?? { written: null, smoothed: null, touched: false };
        this.runs.set(key, run);
        const current = readPath(next, lane.parameterId);
        if (current === null) continue;
        if (run.written !== null && Math.abs(current - run.written) > EPS) run.touched = true;
        if (run.touched) continue;
        const t = laneTimeAt(m, step, clock.bpm);
        if (t < 0 || t > lane.lengthSec) continue;
        const target = timeline.evaluate(lane.id, t);
        const value = run.smoothed === null || !Number.isFinite(alpha) ? target : run.smoothed + (target - run.smoothed) * alpha;
        run.smoothed = value;
        if (Math.abs(value - current) <= EPS) { run.written = current; continue; }
        const updated = writePath(next, lane.parameterId, value);
        if (!updated) continue;
        next = updated;
        run.written = value;
        automated[lane.parameterId] = value;
        changed = true;
      }
      if (changed) {
        this.deps.applyLocal(pluginId, next, automated);
        this.dirty.set(pluginId, next);
      }
      this.maybeSend(pluginId, nowMs);
    }
  }

  private maybeSend(pluginId: string, nowMs: number): void {
    const pending = this.dirty.get(pluginId);
    if (!pending) return;
    const last = this.lastSendMs.get(pluginId);
    if (last !== undefined && nowMs - last < this.sendIntervalMs) return;
    this.lastSendMs.set(pluginId, nowMs);
    this.dirty.delete(pluginId);
    this.deps.send(pluginId, pending);
  }

  private dropPlugin(pluginId: string): void {
    this.dirty.delete(pluginId);
    for (const key of [...this.runs.keys()]) if (key.startsWith(`${pluginId}\u0000`)) this.runs.delete(key);
  }
}
