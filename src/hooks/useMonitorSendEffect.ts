import { useEffect, useSyncExternalStore } from 'react';
import { monitorSendEffectState } from '../core/audio/monitorSendState';
import { readPluginSettings } from '../utils/pluginSettings';
import { audioEngine } from '../utils/audioEngine';
import { webRTCManager } from '../utils/WebRTCManager';

/**
 * TODO 2.1: lokaler V2-Monitor-Send folgt demselben Session-Stand wie der Backend-Main
 * (effectMONK-Modus, Halter, Delegation, `backendMain`-Settings von effect und mixer).
 * Nur lesend: ändert weder Locks noch Settings.
 */
export function useMonitorSendEffect(enabled: boolean, modes: Record<string, string | undefined>, locks: Record<string, { lockedBy?: string | null; active?: boolean }>) {
  const grants = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  const effectMode = modes.effect;
  const owner = locks.effect?.active ? locks.effect.lockedBy ?? null : null;
  const grant = grants.effect ?? null;
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = () => {
      if (timer) clearTimeout(timer);
      const state = monitorSendEffectState({ state: effectMode, owner, delegation: grant,
        effectSettings: readPluginSettings('effect'), mixerSettings: readPluginSettings('mixer') });
      audioEngine.setMonitorSendEffect(state);
      // Delegationsablauf ohne Serverereignis: zum Ablaufzeitpunkt neu bewerten.
      if (state.active && grant && !owner) timer = setTimeout(apply, Math.max(0, grant.expiresAt - Date.now()) + 1);
    };
    apply();
    const offSettings = webRTCManager.onPluginSettings((msg: { pluginId?: unknown }) => { if (msg?.pluginId === 'effect' || msg?.pluginId === 'mixer') apply(); });
    const offSession = webRTCManager.onSessionState(apply);
    return () => { if (timer) clearTimeout(timer); offSettings(); offSession(); };
  }, [enabled, effectMode, owner, grant]);
}
