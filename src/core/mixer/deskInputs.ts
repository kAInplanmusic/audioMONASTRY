/**
 * audioMONASTRY · Pult-Stand: Titelkanäle und übernommene Plugins (Betreiber 2026-12-30)
 * =====================================================================================
 * - Die acht Pultkanäle sind zum Mischen da: jeder trägt einen Titel oder ist frei.
 *   Sie haben eigene Leitungen (`desk1`..`desk8` = `channel9`..`channel16`).
 * - Plugins liegen nie auf einem Pultkanal. Der DJ übernimmt sie in den Main; dann
 *   zählen nur ihr eigener Pegel und ▶/■ des Halters – Fader, Crossfader, Mute und
 *   Solo der Kanäle wirken nicht auf sie.
 * Reine Funktionen: Monitor und Server lesen denselben Stand (`desk` in den Session-Settings).
 */
import { SOURCE_CHANNEL_NUMBERS, type SourcePluginId } from '../../plugins/sourceChannels';

export const DESK_STRIPS = 8;
export const DESK_SOURCES = Object.keys(SOURCE_CHANNEL_NUMBERS) as SourcePluginId[];
export const DESK_PLUGIN_LEVEL = 0.75;

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const level = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : DESK_PLUGIN_LEVEL;

export const isDeskSource = (v: unknown): v is SourcePluginId => typeof v === 'string' && Object.hasOwn(SOURCE_CHANNEL_NUMBERS, v);

export type DeskInput = '' | 'title';
/** Gültiger Kanaleingang; ältere Stände schrieben `title:<Leitung>`. */
export const sanitizeInput = (v: unknown): DeskInput => (typeof v === 'string' && /^title(:[1-8])?$/.test(v) ? 'title' : '');

/** `null` = der DJ hat noch nicht entschieden. */
export interface DeskPlugin { taken: boolean | null; level: number }
export type DeskPlugins = Record<SourcePluginId, DeskPlugin>;

/**
 * Übernommene Plugins. Stände von vor 2026-12-30 kannten Plugins auf Kanälen: was dort lag,
 * gilt als übernommen, mit dem Fader des Kanals als Pegel (ganz alte Stände: Quelle n auf Kanal n).
 */
export function deskPlugins(desk: unknown): DeskPlugins {
  const d = rec(desk), saved = rec(d.plugins);
  const known = d.plugins !== undefined;
  const channels = Array.isArray(d.channels) ? d.channels.map(rec) : [];
  const legacy = !known && channels.length > 0 && !channels.some((c) => typeof c.input === 'string');
  return Object.fromEntries(DESK_SOURCES.map((id, i): [SourcePluginId, DeskPlugin] => {
    if (known) {
      const p = rec(saved[id]);
      return [id, { taken: typeof p.taken === 'boolean' ? p.taken : null, level: level(p.level) }];
    }
    const strip = legacy ? channels[i] : channels.find((c) => c.input === id);
    return [id, { taken: strip ? true : null, level: level(strip?.fader) }];
  })) as DeskPlugins;
}

/** Ein Drop kommt nur mit dem Ja des DJ ins Pult (AGENTS.md); dieses Ja ist seine Übernahme. */
export const isPluginTaken = (id: string, p: DeskPlugin): boolean => p.taken ?? id === 'drop';

/** Anteil eines Plugins am Main (linear); nicht übernommen oder angehalten → 0. */
export function deskPluginGain(plugins: DeskPlugins, id: SourcePluginId, stopped = false): number {
  const p = plugins[id];
  return !stopped && isPluginTaken(id, p) ? p.level : 0;
}
