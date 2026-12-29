/** spatialMONK · vier frei belegbare Effekt-Tasten. Der Text liegt im Session-Stand des Plugins. */
import type { DemoMotionState } from './demoMotion';
import { motionCommandFromText } from './motionCommand';

const MAX_TEXT = 120;
export const DEFAULT_EFFECT_SLOTS: readonly string[] = [
  'Kreis 8 Sekunden endlos', 'Links rechts links rechts 4 Sekunden endlos', 'Acht 10 Sekunden endlos', 'Von hinten nach vorne in 3 Sekunden',
];

export function normalizeEffectSlots(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [];
  return DEFAULT_EFFECT_SLOTS.map((fallback, i) => {
    const text = typeof list[i] === 'string' ? (list[i] as string).trim().slice(0, MAX_TEXT) : '';
    return motionCommandFromText(text).ok ? text : fallback;
  });
}

/** Läuft gerade genau dieser Effekt auf dieser Quelle? */
export function effectSlotActive(text: string, demo: DemoMotionState, sourceId: string): boolean {
  const c = motionCommandFromText(text);
  return c.ok && demo.kind === c.kind && demo.sourceId === sourceId && demo.periodSec === c.options.periodSec
    && !!demo.mirror === !!c.options.mirror && demo.endPhase === c.options.endPhase;
}
