import { DEMO_MAX_PERIOD_S, DEMO_MIN_PERIOD_S, demoPositionAt, startDemo, type DemoMotionKind, type DemoMotionState, type DemoRoom } from './demoMotion';
import type { SpatialVec2 } from './model';
import { parseSpatialMotionText, SPATIAL_MOTION_OPTIONS, type SpatialMotionKind } from './motion';

/**
 * spatialMONK · Text → Bahn (TODO SP-P3-02). Der Text wird nur in einen geprüften
 * Befehl übersetzt; nichts bewegt sich, bevor der Halter ihn übernimmt.
 * Schlüsselwörter, keine generative KI.
 */
interface Mapping { kind: DemoMotionKind; mirror?: true; line?: true }
const TO_DEMO: Record<Exclude<SpatialMotionKind, 'center'>, Mapping> = {
  'orbit-clockwise': { kind: 'circle' }, 'orbit-counterclockwise': { kind: 'circle', mirror: true },
  'front-to-back': { kind: 'front-back', line: true }, 'back-to-front': { kind: 'front-back', mirror: true, line: true },
  'left-to-right': { kind: 'left-right', line: true }, 'right-to-left': { kind: 'left-right', mirror: true, line: true },
  'left-right-left-right': { kind: 'left-right' }, 'front-back-front-back': { kind: 'front-back' },
  diagonal: { kind: 'diagonal', line: true }, 'square-perimeter': { kind: 'square' }, 'figure-eight': { kind: 'figure-eight' },
};

export type MotionCommand =
  | { ok: true; summary: string; options: Pick<DemoMotionState, 'periodSec' | 'mirror' | 'endPhase'>; kind: DemoMotionKind }
  | { ok: false; reason: string };

export function motionCommandFromText(text: string): MotionCommand {
  const parsed = parseSpatialMotionText(text);
  if (!parsed.ok) return parsed;
  if (parsed.kind === 'center') return { ok: false, reason: 'Zur Mitte ist keine Bewegung. Bitte die Position unter „Objekte“ setzen.' };
  const { kind, mirror, line } = TO_DEMO[parsed.kind];
  // Bei Linien meint der Text die Dauer eines Wegs; die Periode ist Hin- und Rückweg.
  const periodSec = parsed.durationSec * (line ? 2 : 1);
  if (periodSec < DEMO_MIN_PERIOD_S || periodSec > DEMO_MAX_PERIOD_S) {
    const f = line ? 2 : 1;
    return { ok: false, reason: `Dauer hier ${DEMO_MIN_PERIOD_S / f} bis ${DEMO_MAX_PERIOD_S / f} Sekunden.` };
  }
  const label = SPATIAL_MOTION_OPTIONS.find((o) => o.value === parsed.kind)!.label;
  const seconds = String(parsed.durationSec).replace('.', ',');
  return {
    ok: true, kind,
    options: { periodSec, ...(mirror ? { mirror } : {}), ...(parsed.loop ? {} : { endPhase: line ? 0.5 as const : 1 as const }) },
    summary: `${label} · ${seconds} s · ${parsed.loop ? 'endlos' : 'einmal, bleibt am Ende stehen'}`,
  };
}

/** Punkte der Bahn für die Vorschau (Meter). */
export function motionCommandPath(command: MotionCommand & { ok: true }, room: DemoRoom, steps = 64): SpatialVec2[] {
  const state = startDemo(command.kind, 'preview', 0, command.options);
  const length = state.periodSec * (state.endPhase ?? 1);
  const points: SpatialVec2[] = [];
  for (let i = 0; i <= steps; i++) {
    // Knapp vor dem Ende bleiben: bei endlosen Bahnen beginnt dort die nächste Runde.
    const p = demoPositionAt(state, room, Math.min(length * i / steps, length * (1 - 1e-9)));
    if (p) points.push(p);
  }
  return points;
}
