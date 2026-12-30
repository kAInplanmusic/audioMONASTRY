/**
 * TODO 2.1 „Send je Kanal – lokaler Monitor": EINE Ableitung des effectMONK-Send-
 * Zustands aus dem Session-Plugin-Stand, gemeinsam für Backend-Main
 * (`server/backendMainProcessorControl.ts`) und lokalen V2-Monitor.
 *
 * - aktiv: wie `mainProcessorSnapshot` – menschlicher Halter im Modus PRO oder
 *   gültige R5-Delegation im Modus AUTO_AI (OFF = nie aktiv).
 * - Parameter: `pluginSettings.effect.backendMain` (gleiche Quelle wie das Backend).
 * - Quell-Sends: `pluginSettings.mixer.backendMain.sources[id].sendEffect`, Kanal
 *   über `SOURCE_CHANNEL_NUMBERS` (drop=1 … stem=8) und `DESK_LINE_NUMBERS` (desk1=9 … desk8=16), Index = Nummer − 1.
 */
import { DESK_LINE_NUMBERS, SOURCE_CHANNEL_NUMBERS } from '../../plugins/sourceChannels';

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

const LINE_NUMBERS: readonly [string, number][] = Object.entries({ ...SOURCE_CHANNEL_NUMBERS, ...DESK_LINE_NUMBERS });

export interface MonitorSpatialReturnState { active: boolean; pan: number; width: number; sourceSends: number[] }

/**
 * TODO 3.5 Lücke 5: Spatial-Return des Backend-Main im Monitor. Autorität wie
 * `mainProcessorSnapshot` (spatialMONK-Halter PRO bzw. gültige Delegation), pan/width aus
 * spatialMONK `backendMain`, Sends aus mixerMONK `backendMain.sources[id].sendSpatial`.
 */
export function monitorSpatialReturnState(input: { state: string | undefined; owner: string | null | undefined; delegation: { expiresAt: number } | null | undefined; spatialSettings: unknown; mixerSettings: unknown; now?: number }): MonitorSpatialReturnState {
  const now = input.now ?? Date.now();
  const delegated = input.state === 'AUTO_AI' && !input.owner && Boolean(input.delegation && input.delegation.expiresAt > now);
  const active = mainProcessorActive('spatial', input.state, input.owner, delegated);
  const p = rec(rec(input.spatialSettings).backendMain);
  const num = (v: unknown, fb: number, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb;
  const sources = rec(rec(rec(input.mixerSettings).backendMain).sources);
  const sourceSends = new Array<number>(LINE_NUMBERS.length).fill(0);
  for (const [id, ch] of LINE_NUMBERS) sourceSends[ch - 1] = num(rec(sources[id]).sendSpatial, 0, 0, 1);
  return { active, pan: num(p.pan, 0, -1, 1), width: num(p.width, 1, 0, 2), sourceSends };
}

export interface MonitorSourceDspState { active: boolean; params: Record<string, unknown>; epoch: string }

/**
 * TODO 3.5 (a): dspMONK je Quelle im Monitor wie Backend-Main. Autorität wie
 * `mainProcessorSnapshot` (dspMONK-Halter PRO bzw. gültige Delegation), Parameter =
 * `pluginSettings.dsp.backendMain` (inkl. `targets`). Epoche aus Halter und Delegations-
 * Generation: ein Wechsel setzt den Filterzustand zurück (Backend zusätzlich bei Revision).
 */
export function monitorSourceDspState(input: { state: string | undefined; owner: string | null | undefined; delegation: { expiresAt: number; generationId?: string } | null | undefined; dspSettings: unknown; now?: number }): MonitorSourceDspState {
  const now = input.now ?? Date.now();
  const delegated = input.state === 'AUTO_AI' && !input.owner && Boolean(input.delegation && input.delegation.expiresAt > now);
  const active = mainProcessorActive('dsp', input.state, input.owner, delegated);
  const dsp = rec(input.dspSettings);
  const params = { ...rec(dsp.backendMain), ...(dsp.suite ? { suite: dsp.suite } : {}) };
  return { active, params, epoch: `${input.owner ?? ''}:${delegated ? input.delegation?.generationId ?? '' : ''}` };
}

export function monitorSendEffectState(input: MonitorSendEffectInput): MonitorSendEffectState {
  const now = input.now ?? Date.now();
  const delegated = input.state === 'AUTO_AI' && !input.owner
    && Boolean(input.delegation && input.delegation.expiresAt > now);
  const active = mainProcessorActive('effect', input.state, input.owner, delegated);
  const params = { ...rec(rec(input.effectSettings).backendMain) };
  const sources = rec(rec(rec(input.mixerSettings).backendMain).sources);
  const sourceSends = new Array<number>(LINE_NUMBERS.length).fill(0);
  for (const [id, ch] of LINE_NUMBERS) {
    const v = rec(sources[id]).sendEffect;
    sourceSends[ch - 1] = typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
  }
  return { active, params, sourceSends };
}
