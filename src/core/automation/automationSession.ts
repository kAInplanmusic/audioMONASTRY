/**
 * audioMONASTRY · Automations-Lanes in der Session (TODO J4)
 * ==========================================================
 * Übernommene Lanes liegen im Session-Plugin-Stand des Plugins, Bereich
 * `automation` (`{ lanes: AutomationLane[] }`). Damit gelten dieselben Regeln
 * wie für alle Plugin-Einstellungen: nur Halter bzw. gültige Delegation
 * schreibt (Serverprüfung in `setPluginSettings`), der Stand wird mit der
 * Session gesichert und steht dem nächsten Halter und nach Reconnect wieder
 * zur Verfügung. Nichts auf dem Gerät.
 *
 * Zeitbasis je Lane (`automation.playback[laneId].timeBase`):
 *   - `'step'`  (neu, Standard bei „Automation übernehmen“): Punktzeiten und
 *     Länge in 16teln. Das Feld heißt aus Kompatibilität weiter `timeSec`.
 *     Tempowechsel verschieben nichts, die Lane bleibt auf dem Raster.
 *   - `'sec'` (Altbestand): Sekunden. Mit gespeichertem `bpm` werden die
 *     Sekunden bei diesem Tempo in 16tel umgerechnet (gleiches Ergebnis wie
 *     eine Step-Lane); `migrateAutomation` schreibt sie beim nächsten Ändern
 *     als Step-Lane. Ohne gespeichertes `bpm` bleibt das bisherige Verhalten
 *     (Sekunden beim aktuellen Tempo) – die Aufnahme-BPM ist unbekannt.
 *
 * Reines Modul (keine Socket-/DOM-Zugriffe), testbar.
 */
import { AutomationTimeline, type AutomationLane, type AutomationCurve } from '../audio/state/automationTimeline';
import { barLengthSixteenths } from '../audio/live/meter';
import { importCapturedLane, STEPS_PER_BAR, CAPTURE_MAX_DEPTH, AUTOMATION_MAX_ARRAY_ITEMS } from './captureAutomation';

export const AUTOMATION_SECTION = 'automation';
export const MAX_SESSION_LANES = 32;
export const MAX_LANE_POINTS = 512;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const CURVES: readonly AutomationCurve[] = ['linear', 'exponential', 'hold'];

/** Gespeicherte Lanes eines Plugin-Stands in eine Timeline (ungültige Lanes fallen weg). */
export function timelineFromSettings(settings: unknown): AutomationTimeline {
  const timeline = new AutomationTimeline();
  const section = isObj(settings) ? settings[AUTOMATION_SECTION] : null;
  const lanes = isObj(section) && Array.isArray(section.lanes) ? section.lanes : [];
  for (const raw of lanes.slice(0, MAX_SESSION_LANES)) {
    if (!isObj(raw) || typeof raw.nodeId !== 'string' || typeof raw.parameterId !== 'string' || !raw.nodeId || !raw.parameterId) continue;
    if (!fin(raw.min) || !fin(raw.max) || raw.min > raw.max) continue;
    const points = (Array.isArray(raw.points) ? raw.points : []).slice(0, MAX_LANE_POINTS)
      .filter((p): p is { timeSec: number; value: number; curve?: unknown } => isObj(p) && fin(p.timeSec) && p.timeSec >= 0 && fin(p.value))
      .map((p) => ({ timeSec: p.timeSec, value: p.value, curve: CURVES.includes(p.curve as AutomationCurve) ? (p.curve as AutomationCurve) : 'linear' as AutomationCurve }));
    const id = timeline.createLane(raw.nodeId, raw.parameterId, { min: raw.min, max: raw.max, defaultValue: fin(raw.defaultValue) ? raw.defaultValue : raw.min });
    timeline.addPoints(id, points);
    if (fin(raw.lengthSec) && raw.lengthSec >= 0) timeline.setLength(id, raw.lengthSec);
  }
  return timeline;
}

export type LaneTimeBase = 'step' | 'sec';

/** Wiedergabe-Angaben je Lane: an/aus, absolute 16tel-Position von Lane-Zeit 0, Zeitbasis. */
export interface LanePlaybackMeta { enabled: boolean; startStep: number; timeBase?: LaneTimeBase; bpm?: number }
export type AutomationSectionValue = { lanes: AutomationLane[]; playback: Record<string, LanePlaybackMeta> };

/** Gespeicherte Wiedergabe-Angaben (`automation.playback`); fehlend = an, Start 0. */
export function playbackMeta(settings: unknown): Record<string, LanePlaybackMeta> {
  const section = isObj(settings) ? settings[AUTOMATION_SECTION] : null;
  const raw = isObj(section) && isObj(section.playback) ? section.playback : {};
  const out: Record<string, LanePlaybackMeta> = {};
  for (const [id, v] of Object.entries(raw).slice(0, MAX_SESSION_LANES)) {
    if (!isObj(v)) continue;
    const m: LanePlaybackMeta = { enabled: v.enabled !== false, startStep: fin(v.startStep) && v.startStep >= 0 ? v.startStep : 0 };
    if (v.timeBase === 'step') m.timeBase = 'step';
    else if (fin(v.bpm) && v.bpm > 0) m.bpm = v.bpm;
    out[id] = m;
  }
  return out;
}

/** 16tel je Sekunde bei `bpm` (4 16tel je Schlag). */
const stepsPerSec = (bpm: number): number => (bpm * STEPS_PER_BAR) / 4 / 60;

/**
 * Lane-Zeit (in der Einheit der Lane) an einer Transportposition. `clockBpm`
 * nur für Alt-Lanes ohne gespeichertes Tempo (bisheriges Verhalten).
 */
export function laneTimeAt(meta: LanePlaybackMeta, step: number, clockBpm: number): number {
  const rel = step - meta.startStep;
  if (meta.timeBase === 'step') return rel;
  const bpm = meta.bpm && meta.bpm > 0 ? meta.bpm : clockBpm;
  return rel / stepsPerSec(bpm);
}

/**
 * Alt-Lanes in Sekunden mit gespeichertem Tempo in 16tel umrechnen. Lanes ohne
 * Tempo bleiben unverändert (`'sec'`, aktuelles Tempo).
 */
export function migrateAutomation(settings: unknown): { timeline: AutomationTimeline; meta: Record<string, LanePlaybackMeta> } {
  const timeline = timelineFromSettings(settings);
  const meta = playbackMeta(settings);
  for (const lane of timeline.listLanes()) {
    const m = meta[lane.id];
    if (!m || m.timeBase === 'step' || !m.bpm) continue;
    const k = stepsPerSec(m.bpm);
    const points = lane.points.map((p) => ({ ...p, timeSec: p.timeSec * k }));
    timeline.clearPoints(lane.id);
    timeline.addPoints(lane.id, points);
    timeline.setLength(lane.id, lane.lengthSec * k);
    meta[lane.id] = { enabled: m.enabled, startStep: m.startStep, timeBase: 'step' };
  }
  return { timeline, meta };
}

/** Bereichsinhalt für `writePluginSettings(id, …, { section: 'automation' })`. */
export function automationSection(timeline: AutomationTimeline, meta: Record<string, LanePlaybackMeta> = {}): AutomationSectionValue {
  const lanes = timeline.listLanes().slice(0, MAX_SESSION_LANES).map((l) => ({ ...l, points: l.points.slice(0, MAX_LANE_POINTS) }));
  const playback: Record<string, LanePlaybackMeta> = {};
  for (const l of lanes) playback[l.id] = meta[l.id] ?? { enabled: true, startStep: 0 };
  return { lanes, playback };
}

/**
 * Erfasste Lane in den gespeicherten Plugin-Stand übernehmen → neuer Bereich.
 * `timing.timeBase` kommt vom Server (`'step'`); fehlt sie, ist die Lane in
 * Sekunden (mit `timing.bpm`, falls bekannt).
 */
export function mergeCapturedLane(settings: unknown, lane: AutomationLane, startStep = 0, timing: { timeBase?: unknown; bpm?: unknown } = {}): AutomationSectionValue {
  const { timeline, meta } = migrateAutomation(settings);
  const id = importCapturedLane(timeline, lane);
  const m: LanePlaybackMeta = { enabled: true, startStep: fin(startStep) && startStep >= 0 ? startStep : 0 };
  if (timing.timeBase === 'step') m.timeBase = 'step';
  else if (fin(timing.bpm) && timing.bpm > 0) m.bpm = timing.bpm;
  meta[id] = m;
  return automationSection(timeline, meta);
}

/** Lane an/aus schalten → neuer Bereich (unbekannte Lane: null). */
export function setLaneEnabled(settings: unknown, laneId: string, enabled: boolean): AutomationSectionValue | null {
  const { timeline, meta } = migrateAutomation(settings);
  if (!timeline.getLane(laneId)) return null;
  meta[laneId] = { ...(meta[laneId] ?? { startStep: 0 }), enabled };
  return automationSection(timeline, meta);
}

/**
 * Terminals speichern oft ihren ganzen Stand ohne Bereich; der Automations-
 * Bereich bleibt dabei erhalten (wie `backendMain`).
 */
export function preserveAutomationSettings(next: object, previous: Record<string, unknown> | null): object {
  if (Object.hasOwn(next, AUTOMATION_SECTION) || !previous || !(AUTOMATION_SECTION in previous)) return next;
  return { ...next, [AUTOMATION_SECTION]: previous[AUTOMATION_SECTION] };
}

/** Parameterpfade aktiver Lanes (Empfänger-Glättung). */
export function automatedParameterPaths(settings: unknown): string[] {
  const section = isObj(settings) ? settings[AUTOMATION_SECTION] : null;
  if (!isObj(section) || !Array.isArray(section.lanes)) return [];
  const meta = playbackMeta(settings);
  const out = new Set<string>();
  for (const raw of section.lanes.slice(0, MAX_SESSION_LANES)) {
    if (!isObj(raw) || typeof raw.parameterId !== 'string' || !raw.parameterId) continue;
    const id = typeof raw.id === 'string' ? raw.id : '';
    if (meta[id]?.enabled === false) continue;
    out.add(raw.parameterId);
  }
  return [...out];
}

/** Numerische Parameter eines Plugin-Stands (Pfad mit Punkten, wie der Capture-Ring). */
export function numericParameterPaths(settings: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, path: string, depth: number): void => {
    if (out.length >= 200) return;
    if (fin(v)) { if (path) out.push(path); return; }
    if (depth >= CAPTURE_MAX_DEPTH) return;
    if (Array.isArray(v)) {
      // Kurze Listen (Pult-Kanalzüge) per Index, gleiche Pfade wie der Capture-Ring.
      if (v.length > AUTOMATION_MAX_ARRAY_ITEMS) return;
      v.forEach((item, i) => walk(item, path ? `${path}.${i}` : String(i), depth + 1));
      return;
    }
    if (!isObj(v)) return;
    for (const key of Object.keys(v)) {
      if (key.includes('::') || key.includes('.')) continue;
      if (depth === 0 && (key === AUTOMATION_SECTION || key === 'clock')) continue;
      walk(v[key], path ? `${path}.${key}` : key, depth + 1);
    }
  };
  walk(settings, '', 0);
  return out;
}

/**
 * Lesbarer Name eines Parameterpfads: Listen-Index (0-basiert im Pfad) wird
 * 1-basiert angezeigt, Pult-Kanalzüge als „Kanal N“ (`desk.channels.3.fader`
 * → „Kanal 4 · fader“). Der gespeicherte Pfad bleibt unverändert.
 */
/** DJ-Kanal-EQ (Betreiber 2026-12-15): Pultfelder hi/mid/low sind hörbare Kanalzug-Bänder in dB. */
const DESK_FIELD_LABEL: Record<string, string> = { hi: 'EQ Hi', mid: 'EQ Mid', low: 'EQ Low' };

export function parameterPathLabel(path: string): string {
  const m = /^desk\.channels\.(\d+)\.(.+)$/.exec(path);
  if (m) return `Kanal ${Number(m[1]) + 1} · ${DESK_FIELD_LABEL[m[2]] ?? m[2]}`;
  return path.split('.').map((k) => (/^\d+$/.test(k) ? `#${Number(k) + 1}` : k)).join('.');
}

export type CaptureRange = { kind: 'last'; bars: 1 | 2 | 4 | 8 } | { kind: 'bars'; fromBar: number; toBar: number };

/** Bereich in absolute 16tel (inklusive); Takte 1-basiert, Projekt-Taktart (fehlt → 4/4). */
export function captureRangeToSteps(range: CaptureRange, currentStep: number, timeSignature?: unknown): { fromStep: number; toStep: number } | null {
  const spb = barLengthSixteenths(timeSignature);
  if (range.kind === 'last') {
    if (!fin(currentStep)) return null;
    const to = Math.max(0, currentStep);
    return { fromStep: Math.max(0, to - range.bars * spb), toStep: to };
  }
  const a = Math.floor(range.fromBar); const b = Math.floor(range.toBar);
  if (!fin(a) || !fin(b) || a < 1 || b < a) return null;
  return { fromStep: (a - 1) * spb, toStep: b * spb };
}

const REJECT_TEXT: Record<string, string> = {
  'not-owner': 'Nur der Halter dieses Plugins kann Automation übernehmen.',
  invalid: 'Ungültige Anfrage: Parameter oder Bereich fehlt.',
  empty: 'Im gewählten Bereich wurden keine Bewegungen dieses Parameters erfasst (Transport muss laufen; nur die letzten 5 Minuten).',
  'no-transport': 'Der Transport läuft nicht – ohne Transportzeit gibt es keinen Bereich.',
};

export function captureRejectionMessage(reason: unknown): string {
  return REJECT_TEXT[String(reason)] ?? `Automation nicht übernommen (${String(reason ?? 'unbekannter Grund')}).`;
}
