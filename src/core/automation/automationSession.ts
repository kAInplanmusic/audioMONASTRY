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
 * Reines Modul (keine Socket-/DOM-Zugriffe), testbar.
 */
import { AutomationTimeline, type AutomationLane, type AutomationCurve } from '../audio/state/automationTimeline';
import { importCapturedLane, STEPS_PER_BAR, CAPTURE_MAX_DEPTH } from './captureAutomation';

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

/** Wiedergabe-Angaben je Lane: an/aus und absolute 16tel-Position von Lane-Zeit 0. */
export interface LanePlaybackMeta { enabled: boolean; startStep: number }
export type AutomationSectionValue = { lanes: AutomationLane[]; playback: Record<string, LanePlaybackMeta> };

/** Gespeicherte Wiedergabe-Angaben (`automation.playback`); fehlend = an, Start 0. */
export function playbackMeta(settings: unknown): Record<string, LanePlaybackMeta> {
  const section = isObj(settings) ? settings[AUTOMATION_SECTION] : null;
  const raw = isObj(section) && isObj(section.playback) ? section.playback : {};
  const out: Record<string, LanePlaybackMeta> = {};
  for (const [id, v] of Object.entries(raw).slice(0, MAX_SESSION_LANES)) {
    if (!isObj(v)) continue;
    out[id] = { enabled: v.enabled !== false, startStep: fin(v.startStep) && v.startStep >= 0 ? v.startStep : 0 };
  }
  return out;
}

/** Bereichsinhalt für `writePluginSettings(id, …, { section: 'automation' })`. */
export function automationSection(timeline: AutomationTimeline, meta: Record<string, LanePlaybackMeta> = {}): AutomationSectionValue {
  const lanes = timeline.listLanes().slice(0, MAX_SESSION_LANES).map((l) => ({ ...l, points: l.points.slice(0, MAX_LANE_POINTS) }));
  const playback: Record<string, LanePlaybackMeta> = {};
  for (const l of lanes) playback[l.id] = meta[l.id] ?? { enabled: true, startStep: 0 };
  return { lanes, playback };
}

/** Erfasste Lane in den gespeicherten Plugin-Stand übernehmen → neuer Bereich. */
export function mergeCapturedLane(settings: unknown, lane: AutomationLane, startStep = 0): AutomationSectionValue {
  const timeline = timelineFromSettings(settings);
  const id = importCapturedLane(timeline, lane);
  const meta = playbackMeta(settings);
  meta[id] = { enabled: true, startStep: fin(startStep) && startStep >= 0 ? startStep : 0 };
  return automationSection(timeline, meta);
}

/** Lane an/aus schalten → neuer Bereich (unbekannte Lane: null). */
export function setLaneEnabled(settings: unknown, laneId: string, enabled: boolean): AutomationSectionValue | null {
  const timeline = timelineFromSettings(settings);
  if (!timeline.getLane(laneId)) return null;
  const meta = playbackMeta(settings);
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

/** Numerische Parameter eines Plugin-Stands (Pfad mit Punkten, wie der Capture-Ring). */
export function numericParameterPaths(settings: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, path: string, depth: number): void => {
    if (out.length >= 200) return;
    if (fin(v)) { if (path) out.push(path); return; }
    if (!isObj(v) || depth >= CAPTURE_MAX_DEPTH) return;
    for (const key of Object.keys(v)) {
      if (key.includes('::') || key.includes('.')) continue;
      if (depth === 0 && (key === AUTOMATION_SECTION || key === 'clock')) continue;
      walk(v[key], path ? `${path}.${key}` : key, depth + 1);
    }
  };
  walk(settings, '', 0);
  return out;
}

export type CaptureRange = { kind: 'last'; bars: 1 | 2 | 4 | 8 } | { kind: 'bars'; fromBar: number; toBar: number };

/** Bereich in absolute 16tel (inklusive); Takte 1-basiert, 4/4. */
export function captureRangeToSteps(range: CaptureRange, currentStep: number): { fromStep: number; toStep: number } | null {
  if (range.kind === 'last') {
    if (!fin(currentStep)) return null;
    const to = Math.max(0, currentStep);
    return { fromStep: Math.max(0, to - range.bars * STEPS_PER_BAR), toStep: to };
  }
  const a = Math.floor(range.fromBar); const b = Math.floor(range.toBar);
  if (!fin(a) || !fin(b) || a < 1 || b < a) return null;
  return { fromStep: (a - 1) * STEPS_PER_BAR, toStep: b * STEPS_PER_BAR };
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
