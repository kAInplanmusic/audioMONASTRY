/**
 * TODO 2.1 „Send je Kanal – lokaler Monitor": EINE Ableitung des effectMONK-Send-
 * Zustands aus dem Session-Plugin-Stand, gemeinsam für Backend-Main
 * (`server/backendMainProcessorControl.ts`) und lokalen V2-Monitor.
 *
 * - aktiv: wie `mainProcessorSnapshot` – menschlicher Halter im Modus PRO oder
 *   gültige R5-Delegation im Modus AUTO_AI (OFF = nie aktiv).
 * - Parameter: `pluginSettings.effect.backendMain` (gleiche Quelle wie das Backend).
 * - Quell-Sends: `pluginSettings.mixer.backendMain.sources[id].sendEffect`, Kanal
 *   über `SOURCE_CHANNEL_NUMBERS` (drop=1 … stem=8, Index = Nummer − 1).
 */
import { SOURCE_CHANNEL_NUMBERS } from '../../plugins/sourceChannels';

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Autorität eines Main-Prozessors (identisch im Backend-Main und im Monitor). */
export function mainProcessorActive(id: string, state: string | undefined, owner: string | null | undefined, delegated: boolean): boolean {
  const manual = Boolean(owner) && (state === 'PRO' || id === 'mixer');
  return manual || delegated;
}

export interface MonitorSendEffectInput {
  /** Modus von effectMONK aus der Session (`OFF` | `PRO` | `AUTO_AI`). */
  state: string | undefined;
  /** Aktueller Lock-Halter von effectMONK (oder null). */
  owner: string | null | undefined;
  /** Serverattestierte effectMONK-Delegation (nur mit AUTO_AI und ohne Halter gültig). */
  delegation: { expiresAt: number } | null | undefined;
  /** Session-Settings von effectMONK bzw. mixerMONK (ganzer Eintrag). */
  effectSettings: unknown;
  mixerSettings: unknown;
  now?: number;
}

export interface MonitorSendEffectState {
  active: boolean;
  params: Record<string, unknown>;
  /** Quell-Send je V2-Kanal (Index 0 = channel1), 0..1. */
  sourceSends: number[];
}

export function monitorSendEffectState(input: MonitorSendEffectInput): MonitorSendEffectState {
  const now = input.now ?? Date.now();
  const delegated = input.state === 'AUTO_AI' && !input.owner
    && Boolean(input.delegation && input.delegation.expiresAt > now);
  const active = mainProcessorActive('effect', input.state, input.owner, delegated);
  const params = { ...rec(rec(input.effectSettings).backendMain) };
  const sources = rec(rec(rec(input.mixerSettings).backendMain).sources);
  const sourceSends = new Array<number>(8).fill(0);
  for (const [id, ch] of Object.entries(SOURCE_CHANNEL_NUMBERS)) {
    const v = rec(sources[id]).sendEffect;
    sourceSends[ch - 1] = typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
  }
  return { active, params, sourceSends };
}
