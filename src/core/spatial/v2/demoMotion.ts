import type { SpatialVec2 } from './model';
import { normalizeMotionPath, pathPositionInto, type MotionPath } from './motionPath';

/**
 * spatialMONK · Demo-Steuerung (TODO 5.1) – reine Bewegungslogik.
 *
 * Kein React, kein Audio, kein Speicher. Der Zustand lebt im Session-Abschnitt
 * `demo` des spatial-Plugins; schreiben darf nur der Halter bzw. eine gültige
 * Delegation (Store prüft). Die Position ist eine reine Funktion von
 * (Zustand, Raum, Zeit seit Start) – alle vier Nutzer sehen damit dieselbe Bahn.
 *
 * Alle Bewegungen sind periodisch und stetig: f(Phase 0) === f(Phase 1), also
 * kein Sprung am Schleifenende. Positionen in Metern, Mittelpunkt (0,0),
 * +X rechts, +Y vorne. Die Auslenkung bleibt innerhalb des Raums
 * (`radius` ≤ DEMO_MAX_RADIUS der halben Seitenlänge).
 */
const DEMO_MOTION_VERSION = 1 as const;
export const DEMO_SECTION = 'demo';
export const DEMO_MIN_PERIOD_S = 2;
export const DEMO_MAX_PERIOD_S = 120;
const DEMO_MIN_RADIUS = 0.1;
export const DEMO_MAX_RADIUS = 0.95;

export type DemoMotionKind =
  | 'off' | 'front' | 'rear' | 'left' | 'right'
  | 'front-back' | 'left-right' | 'circle' | 'diagonal' | 'square' | 'figure-eight' | 'solo' | 'path';

export const DEMO_MOTION_OPTIONS: readonly { kind: DemoMotionKind; label: string }[] = [
  { kind: 'front', label: 'FRONT' }, { kind: 'rear', label: 'REAR' },
  { kind: 'left', label: 'LEFT' }, { kind: 'right', label: 'RIGHT' },
  { kind: 'front-back', label: 'VORN ↔ HINTEN' }, { kind: 'left-right', label: 'LINKS ↔ RECHTS' },
  { kind: 'circle', label: 'KREIS' },
  { kind: 'diagonal', label: 'DIAGONALE' }, { kind: 'square', label: 'QUADRAT' },
  { kind: 'figure-eight', label: 'ACHT' }, { kind: 'solo', label: 'SOLO' },
  { kind: 'off', label: 'ALLES AUS' },
];

const KINDS = new Set<DemoMotionKind>([...DEMO_MOTION_OPTIONS.map((o) => o.kind), 'path']);
const MOVING = new Set<DemoMotionKind>(['front-back', 'left-right', 'circle', 'diagonal', 'square', 'figure-eight', 'path']);
const STATIC = new Set<DemoMotionKind>(['front', 'rear', 'left', 'right']);

export interface DemoMotionState {
  version: typeof DEMO_MOTION_VERSION;
  kind: DemoMotionKind;
  /** Quelle/Kanal, die bewegt wird. */
  sourceId: string;
  periodSec: number;
  /** Anteil der halben Raumseite (je Achse getrennt, Rechteck bleibt Rechteck). */
  radius: number;
  /** Serverzeit des Starts (ms); Phase = (jetzt − Start) / Periode. */
  startedAtMs: number;
  /** Nur bei `solo`: Satelliten-ID aus dem korrigierten Raumplan. */
  soloSpeakerId: string | null;
  /** Gegenrichtung: Linien starten am anderen Ende, Umläufe drehen linksherum. */
  mirror?: true;
  /** Einmaliger Ablauf: hält bei dieser Phase an (0,5 = Hinweg einer Linie, 1 = ein Umlauf). */
  endPhase?: 0.5 | 1;
  /**
   * Nur bei `path` (aufgezeichnete Bahn): in der Session steht sie einmal unter `recordedPaths`,
   * hier nur beim Abspielen (`withRecordedPath`). Ohne sie bewegt sich nichts.
   */
  path?: MotionPath;
}

const DEMO_OFF: DemoMotionState = Object.freeze({
  version: DEMO_MOTION_VERSION, kind: 'off', sourceId: '', periodSec: 8, radius: 0.8,
  startedAtMs: 0, soloSpeakerId: null,
}) as DemoMotionState;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** Validiert einen gespeicherten Demo-Stand; alles Ungültige ergibt `off`. */
export function normalizeDemoMotion(raw: unknown): DemoMotionState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEMO_OFF };
  const v = raw as Record<string, unknown>;
  const kind = KINDS.has(v.kind as DemoMotionKind) ? v.kind as DemoMotionKind : 'off';
  const sourceId = typeof v.sourceId === 'string' ? v.sourceId.slice(0, 64) : '';
  const solo = typeof v.soloSpeakerId === 'string' && v.soloSpeakerId ? v.soloSpeakerId.slice(0, 64) : null;
  if (kind === 'off' || !sourceId || (kind === 'solo' && !solo)) return { ...DEMO_OFF, sourceId };
  const path = kind === 'path' ? normalizeMotionPath(v.path) : null;
  return {
    version: DEMO_MOTION_VERSION, kind, sourceId,
    periodSec: finite(v.periodSec) ? clamp(v.periodSec, DEMO_MIN_PERIOD_S, DEMO_MAX_PERIOD_S) : DEMO_OFF.periodSec,
    radius: finite(v.radius) ? clamp(v.radius, DEMO_MIN_RADIUS, DEMO_MAX_RADIUS) : DEMO_OFF.radius,
    startedAtMs: finite(v.startedAtMs) && v.startedAtMs >= 0 ? v.startedAtMs : 0,
    soloSpeakerId: kind === 'solo' ? solo : null,
    ...(MOVING.has(kind) && v.mirror === true ? { mirror: true as const } : {}),
    ...(MOVING.has(kind) && (v.endPhase === 0.5 || v.endPhase === 1) ? { endPhase: v.endPhase } : {}),
    ...(path ? { path } : {}),
  };
}

/** Demo-Stand der Session mit der Aufnahme seiner Quelle verbinden. */
export function withRecordedPath(demo: DemoMotionState, recorded: unknown): DemoMotionState {
  if (demo.kind !== 'path') return demo;
  const path = normalizeMotionPath((recorded as Record<string, unknown> | null | undefined)?.[demo.sourceId]);
  return path ? { ...demo, path } : demo;
}

export function isMovingDemo(kind: DemoMotionKind): boolean { return MOVING.has(kind); }

export interface DemoRoom { widthM: number; depthM: number }
export interface DemoSpeaker { id: string; role: 'satellite' | 'subwoofer'; positionM: SpatialVec2 }

/**
 * Solo mit sicheren Grenzen: nur ein vorhandener Satellit (kein Sub, kein
 * unbekannter Kanal), Position innerhalb des Raums. Sonst `null` (= aus).
 */
export function soloTarget(state: DemoMotionState, room: DemoRoom,
  speakers: readonly DemoSpeaker[]): SpatialVec2 | null {
  if (state.kind !== 'solo' || !state.soloSpeakerId) return null;
  const s = speakers.find((x) => x.id === state.soloSpeakerId && x.role === 'satellite');
  if (!s) return null;
  const hw = room.widthM / 2, hd = room.depthM / 2;
  if (Math.abs(s.positionM.x) > hw + 1e-9 || Math.abs(s.positionM.y) > hd + 1e-9) return null;
  return { x: s.positionM.x, y: s.positionM.y };
}

/** Phase in [0,1) aus Sekunden seit Start; negative Zeit zählt als 0. */
function demoPhase(state: DemoMotionState, seconds: number): number {
  const t = finite(seconds) && seconds > 0 ? seconds : 0;
  const turns = t / state.periodSec;
  return state.endPhase !== undefined && turns >= state.endPhase ? state.endPhase : turns % 1;
}

/** Bahnpunkt des Zustands zu den Sekunden seit Start, mit Gegenrichtung. */
function statePosition(state: DemoMotionState, room: DemoRoom, seconds: number, out: { x: number; y: number }): boolean {
  if (state.kind === 'path') {
    if (!state.path) return false;
    pathPositionInto(state.path, seconds, state.endPhase === undefined, out);
    out.x *= room.widthM / 2; out.y *= room.depthM / 2;
    return true;
  }
  const p = demoPhase(state, seconds);
  if (!demoPositionAtPhase(state.kind, room, state.radius, p, out)) return false;
  if (state.mirror) { if (state.kind === 'front-back') out.y = -out.y; else out.x = -out.x; }
  return true;
}

const TAU = Math.PI * 2;

/**
 * Position (Meter) zur Phase p ∈ [0,1]. Periodisch: posAtPhase(0) === posAtPhase(1).
 * Schreibt in `out` (keine Allokation, für Block-Schleifen geeignet).
 */
export function demoPositionAtPhase(kind: DemoMotionKind, room: DemoRoom, radius: number,
  p: number, out: { x: number; y: number }): boolean {
  const rx = (room.widthM / 2) * radius, ry = (room.depthM / 2) * radius;
  switch (kind) {
    case 'front': out.x = 0; out.y = ry; return true;
    case 'rear': out.x = 0; out.y = -ry; return true;
    case 'left': out.x = -rx; out.y = 0; return true;
    case 'right': out.x = rx; out.y = 0; return true;
    // Vorn ↔ hinten im Wechsel: Kosinus, stetig in Lage und Geschwindigkeit.
    case 'front-back': out.x = 0; out.y = ry * Math.cos(TAU * p); return true;
    case 'left-right': out.x = -rx * Math.cos(TAU * p); out.y = 0; return true;
    case 'circle': out.x = rx * Math.sin(TAU * p); out.y = ry * Math.cos(TAU * p); return true;
    // Diagonale vorn-links ↔ hinten-rechts und zurück (geschlossen).
    case 'diagonal': { const s = Math.cos(TAU * p); out.x = -rx * s; out.y = ry * s; return true; }
    case 'square': {
      // Umlauf an den Ecken: vorn-links → vorn-rechts → hinten-rechts → hinten-links → zurück.
      const q = (p - Math.floor(p)) * 4;
      const seg = Math.min(3, Math.floor(q)), f = q - seg;
      if (seg === 0) { out.x = -rx + 2 * rx * f; out.y = ry; }
      else if (seg === 1) { out.x = rx; out.y = ry - 2 * ry * f; }
      else if (seg === 2) { out.x = rx - 2 * rx * f; out.y = -ry; }
      else { out.x = -rx; out.y = -ry + 2 * ry * f; }
      return true;
    }
    case 'figure-eight': out.x = rx * Math.sin(TAU * p); out.y = ry * Math.sin(2 * TAU * p); return true;
    default: return false;
  }
}

/**
 * Aktuelle Demo-Position der Quelle (Meter) oder `null`, wenn die Demo aus ist
 * bzw. die Solo-Grenzen nicht erfüllt sind.
 */
export function demoPositionAt(state: DemoMotionState, room: DemoRoom, seconds: number,
  speakers: readonly DemoSpeaker[] = []): SpatialVec2 | null {
  if (state.kind === 'off') return null;
  if (state.kind === 'solo') return soloTarget(state, room, speakers);
  const out = { x: 0, y: 0 };
  return statePosition(state, room, seconds, out) ? out : null;
}

/**
 * Block-genaue Bahn: schreibt für jeden Sample-Frame des Blocks die Position
 * (Meter) in vorbelegte Puffer. Keine Allokation; Phase läuft sample-genau,
 * auch über die Schleifengrenze hinweg.
 */
export function fillDemoMotionBlock(state: DemoMotionState, room: DemoRoom, startSec: number,
  sampleRate: number, outX: Float32Array, outY: Float32Array, frames = outX.length): boolean {
  if (!MOVING.has(state.kind) && !STATIC.has(state.kind)) return false;
  if (!(sampleRate > 0) || frames > outX.length || frames > outY.length) return false;
  const tmp = scratch;
  const t0 = finite(startSec) && startSec > 0 ? startSec : 0;
  for (let i = 0; i < frames; i++) {
    if (!statePosition(state, room, t0 + i / sampleRate, tmp)) return false;
    outX[i] = tmp.x; outY[i] = tmp.y;
  }
  return true;
}
const scratch = { x: 0, y: 0 };

/** Neue Demo starten (nur Halter ruft das; Store prüft zusätzlich). */
export function startDemo(kind: DemoMotionKind, sourceId: string, nowServerMs: number,
  opts: Partial<Pick<DemoMotionState, 'periodSec' | 'radius' | 'soloSpeakerId' | 'mirror' | 'endPhase'>> = {}): DemoMotionState {
  return normalizeDemoMotion({
    version: DEMO_MOTION_VERSION, kind, sourceId, startedAtMs: nowServerMs,
    periodSec: opts.periodSec ?? DEMO_OFF.periodSec, radius: opts.radius ?? DEMO_OFF.radius,
    soloSpeakerId: opts.soloSpeakerId ?? null, mirror: opts.mirror, endPhase: opts.endPhase,
  });
}
