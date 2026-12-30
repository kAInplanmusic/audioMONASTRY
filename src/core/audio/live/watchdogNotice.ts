/**
 * audioMONASTRY · watchdogNotice (TODO K1)
 * =========================================
 * Hauptthread-Seite des Worklet-Watchdogs: Zuordnung V2-Quellkanal →
 * kanonisches Plugin (aus `BACKEND_MAIN_ADAPTERS`, R10, das die Nummern aus
 * `src/plugins/sourceChannels.ts` liest), Meldungstext mit
 * Plugin-Namen, sitzungsweiter Anzeigezustand je Kanal und die
 * Reset-Berechtigung (nur Halter bzw. gültige R5-Delegation).
 *
 * Bewusst getrennt von `workletWatchdog.ts`, damit das Worklet-Bundle keine
 * Session-/Plugin-Module zieht. Reiner Zustand, nichts auf dem Gerät.
 */
import { BACKEND_MAIN_ADAPTERS, type BackendMainPluginId } from '../backendMainAdapter';
import { DESK_LINE_NUMBERS } from '../../../plugins/sourceChannels';
import { isBusTrack, type TrackType } from '../../../types';
import { PROCESSOR_WATCHDOG_PLUGINS, type ProcessorWatchdogPlugin, type WatchdogReason } from './workletWatchdog';

/** V2-Quellkanal, Titelkanal des Pults (`channel9`..`channel16`, Plugin `mixer`) oder überwachter Master-Insert (eq/dsp/effect/master). */
export type WatchdogChannel = TrackType | ProcessorWatchdogPlugin;

const PROCESSOR_SET: ReadonlySet<string> = new Set(PROCESSOR_WATCHDOG_PLUGINS);

const DESK_CHANNEL: ReadonlyMap<string, number> = new Map(Object.entries(DESK_LINE_NUMBERS).map(([id, n]) => [`channel${n}`, Number(id.slice(4))]));

const CHANNEL_PLUGIN: Readonly<Record<string, BackendMainPluginId>> = Object.freeze(
  Object.fromEntries(
    (Object.entries(BACKEND_MAIN_ADAPTERS) as [BackendMainPluginId, { tapSource: string | null }][])
      .filter(([, a]) => a.tapSource)
      .map(([id, a]) => [a.tapSource as string, id]),
  ),
);

export function isWatchdogChannel(v: unknown): v is WatchdogChannel {
  return typeof v === 'string' && (isBusTrack(v) || PROCESSOR_SET.has(v));
}

/** Kanal → kanonische Plugin-ID (channel1 → drop …); unbekannt → null. */
export function watchdogPluginOf(channel: string): BackendMainPluginId | null {
  if (PROCESSOR_SET.has(channel)) return channel as BackendMainPluginId;
  return DESK_CHANNEL.has(channel) ? 'mixer' : CHANNEL_PLUGIN[channel] ?? null;
}

/** Plugin-ID → V2-Quellkanal; Plugins ohne eigenen Quellkanal → null. mixerMONK: der stummgeschaltete Titelkanal. */
export function watchdogChannelOf(pluginId: string, state: WatchdogStateMap = {}): WatchdogChannel | null {
  if (pluginId === 'mixer') return (Object.keys(state) as WatchdogChannel[]).find((c) => DESK_CHANNEL.has(c)) ?? null;
  if (PROCESSOR_SET.has(pluginId)) return pluginId as ProcessorWatchdogPlugin;
  const a = (BACKEND_MAIN_ADAPTERS as Record<string, { tapSource: string | null }>)[pluginId];
  return a?.tapSource && isWatchdogChannel(a.tapSource) ? a.tapSource : null;
}

function watchdogPluginLabel(channel: string): string {
  const id = watchdogPluginOf(channel), desk = DESK_CHANNEL.get(channel);
  if (desk) return `mixerMONK Kanal ${desk}`;
  return id ? `${id}MONK` : channel;
}

/** Meldung für alle Nutzer, z. B. „dropMONK: Übersteuerung – stummgeschaltet“. */
export function watchdogPluginNotice(channel: string, reason: WatchdogReason): string {
  const why = reason === 'nan' ? 'ungültige Werte (NaN/Inf)' : 'Übersteuerung';
  return `${watchdogPluginLabel(channel)}: ${why} – stummgeschaltet`;
}

interface WatchdogTripState { reason: WatchdogReason; senderUserId: string; ts: number }
export type WatchdogStateMap = Readonly<Partial<Record<WatchdogChannel, WatchdogTripState>>>;

/** Wendet ein Server-Ereignis (`worklet-watchdog` / `worklet-watchdog-reset`) an. */
export function applyWatchdogEvent(
  state: WatchdogStateMap,
  kind: 'trip' | 'reset',
  msg: unknown,
): WatchdogStateMap {
  const m = msg as { channel?: unknown; reason?: unknown; senderUserId?: unknown; ts?: unknown } | null;
  if (!m || !isWatchdogChannel(m.channel)) return state;
  if (kind === 'reset') {
    if (!state[m.channel]) return state;
    const next = { ...state };
    delete next[m.channel];
    return next;
  }
  if (m.reason !== 'nan' && m.reason !== 'clip') return state;
  return {
    ...state,
    [m.channel]: { reason: m.reason, senderUserId: String(m.senderUserId ?? '?'), ts: typeof m.ts === 'number' ? m.ts : Date.now() },
  };
}

/**
 * Darf `userId` den Watchdog von `channel` zurücksetzen? Nur der aktuelle
 * menschliche Halter des zugeordneten Plugins oder der Inhaber einer gültigen
 * Delegation (Prüfung über die übergebenen, bestehenden Lock-/Delegationsprüfer).
 */
export function canResetWatchdog(
  channel: string,
  userId: string,
  deps: { lockOwner: (pluginId: string) => string | null | undefined; delegationValid: (pluginId: string) => boolean },
): boolean {
  const pluginId = watchdogPluginOf(channel);
  if (!pluginId || !userId) return false;
  return deps.lockOwner(pluginId) === userId || deps.delegationValid(pluginId);
}
