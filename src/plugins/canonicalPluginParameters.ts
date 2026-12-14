/**
 * Kanonische Adapter-Instanzen der App und der UI-Pfad zu `setParameter()`.
 *
 * `registry.ts` hängt dieselben Instanzen an die Plugin-Einträge. Ein Rack/
 * Terminal schreibt Parameter über `setCanonicalPluginParameter()`: nur der
 * Halter (zentraler Lock bzw. gültige R5-Delegation, `isPluginSettingsHolder`)
 * erreicht den Adapter; zusätzlich prüft der Adapter selbst
 * `context.isLockedByOther`. Die Quelle der Wahrheit für den Stand bleiben die
 * Session-Plugin-Settings des Terminals.
 */
import type { CanonicalPluginId, PluginInterface, PluginParameterValue, PluginRuntimeContext } from './plugin_interface';
import { createPluginAdapters } from './adapters';
import { audioEngineBackend } from '../core/audio/AudioEngineBackend';
import { isPluginSettingsHolder } from '../utils/pluginSettings';
import { webRTCManager } from '../utils/WebRTCManager';

let adapters: Record<CanonicalPluginId, PluginInterface> | null = null;
const bound = new WeakSet<PluginInterface>();

export function getCanonicalPluginAdapters(): Record<CanonicalPluginId, PluginInterface> {
  if (!adapters) adapters = createPluginAdapters();
  return adapters;
}

type HolderCheck = (pluginId: string) => boolean;

function uiContext(isHolder: HolderCheck): PluginRuntimeContext {
  return {
    audio: audioEngineBackend,
    get userId() { return webRTCManager.userId; },
    // Lock-Erwerb läuft über den PluginManager (Server), nicht über den Adapter.
    requestLock: () => false,
    releaseLock: () => undefined,
    isLockedByOther: (pluginId) => !isHolder(pluginId),
    log: () => undefined,
  };
}

/**
 * Schreibt einen Parameter auf den kanonischen Adapter – nur für den Halter.
 * Rückgabe: true, wenn der Wert den Adapter erreicht hat.
 */
export function setCanonicalPluginParameter(
  pluginId: CanonicalPluginId,
  parameter: PluginParameterValue,
  isHolder: HolderCheck = isPluginSettingsHolder,
  target: PluginInterface = getCanonicalPluginAdapters()[pluginId],
): boolean {
  if (!target || !isHolder(pluginId)) return false;
  if (!bound.has(target)) {
    // Kontext wird synchron gesetzt; onInitialize der Adapter ist hier leer bzw. best-effort.
    void target.initialize(uiContext(isHolder)).catch(() => undefined);
    bound.add(target);
  }
  target.setParameter(parameter);
  return true;
}
