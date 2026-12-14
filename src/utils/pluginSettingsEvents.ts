/**
 * Abo auf eingehende Plugin-Settings (Server → offenes Terminal).
 *
 * `src/utils/pluginSettings.ts` meldet hier jeden vom Server übernommenen
 * Stand (Settings-Update, Undo/Redo, KI-Delegation, Snapshot, Reset). Eigene
 * Schreibvorgänge werden nicht gemeldet – damit entsteht keine Schreibschleife.
 * Eigene Datei ohne Socket/Store, damit Tests den Store mocken können.
 */
/** `local`: Stand stammt aus der eigenen Automations-Wiedergabe (schon geglättet). */
export interface PluginSettingsEventMeta { local?: boolean }
export type PluginSettingsListener = (settings: Record<string, unknown> | null, meta?: PluginSettingsEventMeta) => void;

const listeners = new Map<string, Set<PluginSettingsListener>>();

export function subscribePluginSettings(pluginId: string, listener: PluginSettingsListener): () => void {
  let set = listeners.get(pluginId);
  if (!set) { set = new Set(); listeners.set(pluginId, set); }
  set.add(listener);
  return () => {
    const current = listeners.get(pluginId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(pluginId);
  };
}

export function emitPluginSettings(pluginId: string, settings: Record<string, unknown> | null, meta?: PluginSettingsEventMeta): void {
  listeners.get(pluginId)?.forEach((listener) => listener(settings, meta));
}

/** Plugins mit aktivem Abo (für Snapshot/Reset). */
export function subscribedPluginIds(): string[] {
  return [...listeners.keys()];
}
