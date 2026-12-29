import { useEffect, useSyncExternalStore } from 'react';
import { mainProcessorActive, monitorSendEffectState, monitorSourceDspState, monitorSpatialReturnState } from '../core/audio/monitorSendState';
import { readPluginSettings } from '../utils/pluginSettings';
import { audioEngine } from '../utils/audioEngine';
import { webRTCManager } from '../utils/WebRTCManager';
import { subscribeLocalPluginWrite } from '../utils/pluginSettingsEvents';
import { applyWaveformMessage } from './useBackendWaveform';
import { mainLoudnessTarget, masterMainParameters } from '../core/dsp/loudnessFollow';
import { deskMasterLevel } from '../core/mixer/deskChannel';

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
    const offLocal = subscribeLocalPluginWrite('effect', apply);
    const offLocal2 = subscribeLocalPluginWrite('mixer', apply);
    const offSession = webRTCManager.onSessionState(apply);
    return () => { if (timer) clearTimeout(timer); offSettings(); offLocal(); offLocal2(); offSession(); };
  }, [enabled, effectMode, owner, grant]);
}

/**
 * TODO 3.5 Lücke 5: lokaler Monitor bildet den Spatial-Return des Backend-Main nach
 * (spatialMONK-Modus/Halter/Delegation + `backendMain` von spatial und mixer). Nur lesend.
 */
export function useMonitorSpatialReturn(enabled: boolean, modes: Record<string, string | undefined>, locks: Record<string, { lockedBy?: string | null; active?: boolean }>) {
  const grants = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  const mode = modes.spatial;
  const owner = locks.spatial?.active ? locks.spatial.lockedBy ?? null : null;
  const grant = grants.spatial ?? null;
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = () => {
      if (timer) clearTimeout(timer);
      const state = monitorSpatialReturnState({ state: mode, owner, delegation: grant,
        spatialSettings: readPluginSettings('spatial'), mixerSettings: readPluginSettings('mixer') });
      audioEngine.setMonitorSpatialReturn(state);
      if (state.active && grant && !owner) timer = setTimeout(apply, Math.max(0, grant.expiresAt - Date.now()) + 1);
    };
    apply();
    const offSettings = webRTCManager.onPluginSettings((msg: { pluginId?: unknown }) => { if (msg?.pluginId === 'spatial' || msg?.pluginId === 'mixer') apply(); });
    const offLocal = subscribeLocalPluginWrite('spatial', apply);
    const offLocal2 = subscribeLocalPluginWrite('mixer', apply);
    const offSession = webRTCManager.onSessionState(apply);
    return () => { if (timer) clearTimeout(timer); offSettings(); offLocal(); offLocal2(); offSession(); };
  }, [enabled, mode, owner, grant]);
}

/**
 * TODO 3.5 / AGENTS.md #8: der lokale Monitor bildet den Backend-Main-Limiter nach.
 * Gleiche Autorität wie `mainProcessorSnapshot` (masterMONK-Halter im Modus PRO oder
 * gültige Delegation) und dieselben `backendMain`-Settings. Nur lesend.
 * „Lautheit angleichen“: gemessen wird nur im Backend-Main; der Monitor fährt dessen
 * gemeldeten Gain nach (dieses Gerät hört nicht immer alle Quellen des Main).
 */
export function useMonitorMasterLimiter(enabled: boolean, modes: Record<string, string | undefined>, locks: Record<string, { lockedBy?: string | null; active?: boolean }>) {
  const grants = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  const masterMode = modes.master;
  const owner = locks.master?.active ? locks.master.lockedBy ?? null : null;
  const grant = grants.master ?? null;
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let makeupDb = 0;
    const apply = () => {
      if (timer) clearTimeout(timer);
      const now = Date.now();
      const delegated = masterMode === 'AUTO_AI' && !owner && Boolean(grant && grant.expiresAt > now);
      const active = mainProcessorActive('master', masterMode, owner, delegated);
      const parameters = masterMainParameters(readPluginSettings<Record<string, unknown>>('master'));
      if (Number.isNaN(mainLoudnessTarget(active, parameters))) makeupDb = 0;
      audioEngine.setMonitorMasterLimiter(active, parameters, makeupDb);
      if (active && grant && !owner) timer = setTimeout(apply, Math.max(0, grant.expiresAt - now) + 1);
    };
    apply();
    const offSettings = webRTCManager.onPluginSettings((msg: { pluginId?: unknown }) => { if (msg?.pluginId === 'master') apply(); });
    // Eigene Schreibvorgänge (Halter) kommen nicht als Server-Echo zurück.
    const offLocal = subscribeLocalPluginWrite('master', apply);
    const offMakeup = webRTCManager.onWaveformPeak((msg) => {
      const next = applyWaveformMessage(null, msg)?.makeupDb ?? makeupDb;
      if (Math.abs(next - makeupDb) < 0.01) return;
      makeupDb = next;
      apply();
    });
    const offSession = webRTCManager.onSessionState(apply);
    return () => { if (timer) clearTimeout(timer); offSettings(); offLocal(); offMakeup(); offSession(); };
  }, [enabled, masterMode, owner, grant]);
}

/**
 * TODO 3.5: Pult-Master-Fader (`mixer.desk.master`) im Monitor aus dem Session-Stand, wie
 * Backend-Main (`mixerDeskParameters().masterLevel`, nur mit Mixer-Halter, sonst 1).
 * Einzige Stelle, die die Monitor-Stufe setzt; nur lesend.
 */
export function useMonitorDeskMaster(enabled: boolean, modes: Record<string, string | undefined>, locks: Record<string, { lockedBy?: string | null; active?: boolean }>) {
  const mode = modes.mixer;
  const owner = locks.mixer?.active ? locks.mixer.lockedBy ?? null : null;
  useEffect(() => {
    if (!enabled) return;
    const apply = () => {
      const active = mainProcessorActive('mixer', mode, owner, false);
      const desk = readPluginSettings<Record<string, unknown>>('mixer', { section: 'desk' });
      audioEngine.setMasterVolume(active ? deskMasterLevel(desk?.master) : 1);
    };
    apply();
    const offSettings = webRTCManager.onPluginSettings((msg: { pluginId?: unknown }) => { if (msg?.pluginId === 'mixer') apply(); });
    const offLocal = subscribeLocalPluginWrite('mixer', apply);
    const offSession = webRTCManager.onSessionState(apply);
    return () => { offSettings(); offLocal(); offSession(); };
  }, [enabled, mode, owner]);
}

/**
 * TODO 3.5 (a): lokaler Monitor hört dspMONK je Quelle wie der Backend-Main
 * (dspMONK-Modus/Halter/Delegation + `dsp.backendMain` inkl. `targets`). Nur lesend.
 */
export function useMonitorSourceDsp(enabled: boolean, modes: Record<string, string | undefined>, locks: Record<string, { lockedBy?: string | null; active?: boolean }>) {
  const grants = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  const mode = modes.dsp;
  const owner = locks.dsp?.active ? locks.dsp.lockedBy ?? null : null;
  const grant = grants.dsp ?? null;
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = () => {
      if (timer) clearTimeout(timer);
      const state = monitorSourceDspState({ state: mode, owner, delegation: grant, dspSettings: readPluginSettings('dsp') });
      audioEngine.setMonitorSourceDsp(state);
      if (state.active && grant && !owner) timer = setTimeout(apply, Math.max(0, grant.expiresAt - Date.now()) + 1);
    };
    apply();
    const offSettings = webRTCManager.onPluginSettings((msg: { pluginId?: unknown }) => { if (msg?.pluginId === 'dsp') apply(); });
    const offLocal = subscribeLocalPluginWrite('dsp', apply);
    const offSession = webRTCManager.onSessionState(apply);
    return () => { if (timer) clearTimeout(timer); offSettings(); offLocal(); offSession(); };
  }, [enabled, mode, owner, grant]);
}
