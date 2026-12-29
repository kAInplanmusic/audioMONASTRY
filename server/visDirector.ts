/**
 * Modellhilfe der Visuals-Regie (Betreiber 2026-12-29).
 * =====================================================
 * Die Regie läuft regelbasiert in der Vorschau des Mixer-Halters (`src/core/visual/visDirection.ts`). Hier kommt nur
 * der Vorschlag eines Sprachmodells dazu, über den `VisAgent` (Stufenwahl, Zeitlimits, Prüfung der Antwort).
 *
 * Kostenbremse: gefragt wird nur eine Rolle, die ohnehin läuft; geweckt wird nichts. Jede Anfrage verlängert die
 * Leerlaufzeit des Pods, deshalb gibt es Fragen ohne Textwunsch nur kurz nach einem Wunsch und höchstens
 * `MAX_PER_HOUR` Fragen je Stunde. Alles andere beantwortet der Client mit seinen Regeln.
 */
import { z } from 'zod';
import { VisAgent, sanitizeDecision, type AgentContext, type Decision, type VisLlm } from '../src/core/visual/visAgent';
import { VISUAL_PRESETS } from '../src/core/visual/visualPresets';

export const AUTO_WINDOW_MS = 10 * 60_000;
export const MAX_PER_HOUR = 60;

const counts = z.record(z.string().max(16), z.number().int().min(0).max(100_000));
const DirectorRequest = z.object({
  music: z.object({
    bpm: z.number().min(0).max(400),
    energy: z.number().min(0).max(1),
    section: z.enum(['intro', 'build', 'drop', 'break', 'outro', 'unknown']),
    sectionIndex: z.number().int().min(0).max(1_000_000),
  }),
  look: z.unknown(),
  catalog: z.object({ moods: counts, energies: counts }),
  request: z.string().max(200).optional(),
});

export type DirectorAnswer =
  | { ok: true; source: 'small' | 'large'; decision: Decision; latencyMs: number }
  | { ok: false; reason: 'INVALID' | 'VISUALS_OFF' | 'MODEL_OFF' | 'MODEL_NOT_RUNNING' | 'RATE_LIMITED' | 'NO_ANSWER' };

export interface VisDirectorDeps {
  llm: VisLlm;
  visualsEnabled: () => boolean;
  /** Darf ein echtes Sprachmodell gefragt werden (KI an, keine Simulation)? */
  modelAllowed: () => boolean;
  /** Läuft die Rolle dieser Stufe gerade? Weckt nichts. */
  running: (tier: 'small' | 'large') => boolean;
  now?: () => number;
}

export function createVisDirector(deps: VisDirectorDeps): (raw: unknown) => Promise<DirectorAnswer> {
  const now = deps.now ?? Date.now;
  const notRunning = () => Promise.reject(new Error('model not running'));
  // Vor JEDEM Aufruf geprüft: auch die Weiterleitung klein -> groß darf keinen ruhenden Pod wecken.
  const agent = new VisAgent({
    now,
    llm: {
      small: (req) => (deps.running('small') ? deps.llm.small(req) : notRunning()),
      large: (req) => (deps.running('large') ? deps.llm.large(req) : notRunning()),
    },
  });
  let lastWishMs = -Infinity;
  let asked: number[] = [];

  return async (raw) => {
    const parsed = DirectorRequest.safeParse(raw);
    if (!parsed.success) return { ok: false, reason: 'INVALID' };
    if (!deps.visualsEnabled()) return { ok: false, reason: 'VISUALS_OFF' };
    if (!deps.modelAllowed()) return { ok: false, reason: 'MODEL_OFF' };
    if (!deps.running('small') && !deps.running('large')) return { ok: false, reason: 'MODEL_NOT_RUNNING' };
    const { music, catalog, request } = parsed.data;
    const wish = request?.trim() ?? '';
    const at = now();
    asked = asked.filter((t) => at - t < 3_600_000);
    if (asked.length >= MAX_PER_HOUR || (!wish && at - lastWishMs > AUTO_WINDOW_MS)) return { ok: false, reason: 'RATE_LIMITED' };
    if (wish) lastWishMs = at;

    const summary = { ...catalog, presetIds: VISUAL_PRESETS.map((p) => p.id) };
    // Der Look geht als Text ins Modell: nur geprüfte Felder.
    const look = sanitizeDecision({ look: parsed.data.look }, summary)?.look ?? {};
    const ctx: AgentContext = {
      music: music as AgentContext['music'],
      look: { effects: 'off', maxEffects: 2, presetId: null, mood: null, energy: null, fadeS: 1, minDwellS: 6, ...look },
      catalog: summary,
      ...(wish ? { userRequest: wish } : {}),
    };
    const step = await agent.step('auto', ctx);
    if (step.source !== 'none') asked.push(at);
    if ((step.source !== 'small' && step.source !== 'large') || !step.decision) {
      return { ok: false, reason: step.source === 'none' ? 'RATE_LIMITED' : 'NO_ANSWER' };
    }
    return { ok: true, source: step.source, decision: { look: step.decision.look, note: step.decision.note }, latencyMs: step.latencyMs ?? 0 };
  };
}
