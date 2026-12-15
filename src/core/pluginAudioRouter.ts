/**
 * audioMONASTRY · PluginAudioRouter (P0-2)
 * =========================================
 * Zentrale Schicht `pluginId → { source, mixerChannel, insertBus, activate(),
 * deactivate() }`. OFF = raus aus der Signalkette, AUTO_AI/PRO = Einspeisung.
 *
 * ARCH-PLUGIN-001: Exakt die 16 echten MONKs sind registriert. System-Module
 * (mastergraph/ai/perfor) und der Settings-Layer (MIDI/Controller) sind
 * bewusst KEINE Plugin-Routen. Unbekannte IDs werden geloggt und ignoriert.
 */
import { audioEngine, pluginAudioChannels } from '../utils/audioEngine';
import type { TrackType } from '../types';
import {
  SIGNAL_CHAIN_ORDER,
  isChannelInsert,
  signalOrderIndex,
  signalStageOf,
  type SignalStageId,
} from '../plugins/signalChain';

export type PluginActiveState = 'AUTO_AI' | 'PRO';
type PluginIsolationLevel = 'insert' | 'channel-insert' | 'send' | 'ui-only';

export interface PluginRouteConfig {
  id: string;
  /** Kanal(e), auf die das Plugin seine Quelle einspeist. */
  channels: TrackType[];
  /** Audio-Quellklasse des Plugins. */
  source: 'synth' | 'drum' | 'sampler' | 'voice' | 'channel' | 'ui-only';
  /** TRUE wenn dieses Plugin Audio auf MAIN einspeisen darf. */
  mainFeeder: boolean;
  /**
   * AM-E2-1: Audio-Isolation-Level des Plugins.
   *   insert  = eigene Quelle → Kanalzug → MAIN (z. B. synth/drum/sampler)
   *   channel-insert = verarbeitet jede Quelle im Kanalzug vor der Summe,
   *             ohne eigene Quelle/MAIN-Einspeisung (spatial; `signalChain.isChannelInsert`)
   *   send    = Bus-Einspeisung / Send-Ziel (mixer)
   *   ui-only = kein Audio-Graph (z. B. biblio/master/record)
   */
  isolation: PluginIsolationLevel;
  /**
   * Stufe im **linearen Signalweg** (`plugins/signalChain.ts`): Quellen → Mixer
   * → Nachbearbeitung → Recorder → Ausgang. `null` = kein Plugin der Kette
   * (System-Module wie ai/perfor).
   *
   * Abgrenzung zu `isolation`: die Isolation sagt, *wie* eingespeist wird
   * (insert/send/ui-only), die Stufe sagt, *wo* im Pfad das Plugin liegt. Beide
   * Aussagen sind unabhängig – `biblio` ist z. B. eine Quelle (Stufe `sources`),
   * speist aber selbst nichts in MAIN ein (`ui-only`).
   */
  chainStage: SignalStageId | null;
  /** Position im Signalweg (0 = erste Quelle). `-1` = nicht in der Kette. */
  chainIndex: number;
}

const PLUGIN_ROUTE_DEFS: Array<[string, PluginRouteConfig['source'], boolean]> = [
  // UI2-P0-001: mixer/effect/spatial/eq/dsp/master/record sind KEINE eigenen
  // Kanaele mehr, sondern die Summe bzw. Stufen der Signalkette. Der Mixer
  // bleibt Send-Ziel -> source 'channel' (isolation 'send'), damit FX-Sends
  // weiter validierbar sind. Die 8 Quellen sind die einzigen Kanal-Feeder.
  ['mixer', 'channel', true],
  ['drop', 'sampler', true],
  ['song', 'sampler', true],
  ['effect', 'ui-only', false],
  ['syntisampler', 'synth', true],
  ['drumsampler', 'drum', true],
  ['instru', 'synth', true],
  ['biblio', 'ui-only', false],
  ['voice', 'voice', true],
  ['sound', 'sampler', true],
  ['stem', 'sampler', true],
  ['spatial', 'channel', false], // isolation 'channel-insert' (vor der Summe)
  ['eq', 'ui-only', false],
  ['dsp', 'ui-only', false],
  ['master', 'ui-only', false],
  ['record', 'ui-only', false],
  // System-Module (keine Plugin-Slots, aber für State-Sync/Routing bekannt):
  ['ai', 'ui-only', false],
  ['perfor', 'ui-only', false],
];

const ROUTES: Record<string, PluginRouteConfig> = Object.fromEntries(
  PLUGIN_ROUTE_DEFS.map(([id, source, mainFeeder]) => [
    id,
    {
      id,
      channels: pluginAudioChannels(id),
      source,
      mainFeeder,
      isolation: isolationFor(id, source),
      chainStage: signalStageOf(id)?.id ?? null,
      chainIndex: signalOrderIndex(id),
    },
  ]),
);

/** AM-E2-1: Isolation-Level aus der Quellklasse ableiten. */
function isolationFor(id: string, source: PluginRouteConfig['source']): PluginIsolationLevel {
  // Kanal-Insert vor der Summe (Vertrag insertScope 'channel'); kein Send-Weg.
  if (isChannelInsert(id)) return 'channel-insert';
  if (source === 'ui-only') return 'ui-only';
  if (source === 'channel') return 'send';
  return 'insert';
}

/**
 * AM-E2-1: Routing-Matrix validieren (P2-4-Vorprüfung, serverlos).
 *
 * UI2-P0-001: Nur `insert`-Routen sind echte Quellen und brauchen daher ein
 * Kanalziel. `send`-Routen (Mixer) speisen in einen Bus ein — sie haben per
 * Definition keinen eigenen Kanalzug mehr. `ui-only` hat gar keinen Graph.
 */
export function validateRoutingMatrix(ids: readonly string[]): string[] {
  const violations: string[] = [];
  for (const id of ids) {
    const route = ROUTES[id];
    if (!route) {
      violations.push(`${id}: nicht registriert`);
      continue;
    }
    if (route.isolation === 'insert' && route.channels.length === 0) {
      violations.push(`${id}: Audio-Quelle ohne Kanalziel (isolation=${route.isolation})`);
    }
    for (const ch of route.channels) {
      if (!/^channel[1-8]$/.test(ch)) {
        violations.push(`${id}: ungültiges Kanalziel ${ch}`);
      }
    }
  }
  return violations;
}

export const PLUGIN_ROUTE_IDS: readonly string[] = Object.freeze(Object.keys(ROUTES));

export function getPluginRoute(id: string): PluginRouteConfig | undefined {
  return ROUTES[id];
}

export function listPluginRoutes(): PluginRouteConfig[] {
  return Object.values(ROUTES);
}

/**
 * Prüfpunkt Signalkette: Jedes Plugin der Kette muss im Router existieren.
 * Ein fehlender Eintrag wäre ein Loch im Pfad – die Kette ist die Quelle, der
 * Router die Ausführung. Leere Liste = deckungsgleich.
 */
export function missingChainRoutes(): string[] {
  return SIGNAL_CHAIN_ORDER.filter((id) => !ROUTES[id]);
}

/** Die Routen in Signalweg-Reihenfolge (ohne die System-Module am Ende). */
export function listRoutesInChainOrder(): PluginRouteConfig[] {
  return SIGNAL_CHAIN_ORDER
    .map((id) => ROUTES[id])
    .filter((route): route is PluginRouteConfig => Boolean(route));
}

/**
 * Aktiviert ein Plugin (OFF → AUTO_AI/PRO).
 * Unbekannte IDs werden geloggt und ignoriert.
 */
export function activatePlugin(id: string, state: PluginActiveState): void {
  const route = ROUTES[id];
  if (!route) {
    console.warn('[pluginAudioRouter] unbekannte Plugin-ID ignoriert:', id);
    return;
  }
  try {
    audioEngine.activatePlugin(id, state);
  } catch (e) {
    console.warn('[pluginAudioRouter] activate fehlgeschlagen:', id, (e as Error).message);
  }
}

/**
 * Deaktiviert ein Plugin (→ OFF): Signalquelle trennen bzw. sanft stummschalten.
 */
export function deactivatePlugin(id: string): void {
  const route = ROUTES[id];
  if (!route) {
    console.warn('[pluginAudioRouter] unbekannte Plugin-ID ignoriert:', id);
    return;
  }
  try {
    audioEngine.deactivatePlugin(id);
    // NEW-D1-2: mixerMONK ist die einzige MAIN-Einspeisung – OFF stoppt Main+Clock.
    if (id === 'mixer') (audioEngine as any).stopMainAndClock?.();
  } catch (e) {
    console.warn('[pluginAudioRouter] deactivate fehlgeschlagen:', id, (e as Error).message);
  }
}

/**
 * Zentrale Zustands-Transition für ModuleStateContext/PluginManager:
 * OFF → deactivate, AUTO_AI/PRO → activate.
 */
export function routeModuleState(id: string, state: 'OFF' | PluginActiveState): void {
  if (state === 'OFF') deactivatePlugin(id);
  else activatePlugin(id, state);
}

/** Prüfpunkt P0-2: keine unbekannten Plugin-IDs im Router-Register. */
export function assertAllPluginIdsRegistered(ids: readonly string[]): string[] {
  const missing = ids.filter((id) => !ROUTES[id]);
  return missing;
}
