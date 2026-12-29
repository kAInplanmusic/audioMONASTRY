import { useEffect, useSyncExternalStore } from 'react';
import { useSamples } from '../context/SampleContext';
import type { MpcPreset } from '../core/instrument/synti/settings';
import { audioEngine } from '../utils/audioEngine';
import { subscribeLocalPluginWrite } from '../utils/pluginSettingsEvents';
import { adoptUploadedSamples, applyMpcPreset, applySyntiSettings } from '../utils/syntiSession';
import { webRTCManager } from '../utils/WebRTCManager';
import { useLivePluginSettings } from './useLivePluginSettings';

/**
 * Verbindet den Session-Stand des syntisamplerMONK mit seinem Klangerzeuger –
 * unabhängig davon, ob das Fenster offen ist. Muster laufen nur auf dem Gerät
 * des Halters bzw. des delegierenden Nutzers.
 */
export function useSyntiSession(enabled: boolean, mode: string | undefined, lock: { lockedBy?: string | null; active?: boolean } | undefined): void {
  const grants = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  const me = webRTCManager.userId;
  const owned = enabled && ((mode === 'PRO' && lock?.active === true && lock.lockedBy === me)
    || (mode === 'AUTO_AI' && grants.syntisampler?.delegatedBy === me));
  useLivePluginSettings<Record<string, unknown>>('syntisampler', (settings) => applySyntiSettings(settings));
  useEffect(() => {
    if (!enabled) return;
    applySyntiSettings();
    return subscribeLocalPluginWrite('syntisampler', () => applySyntiSettings());
  }, [enabled]);
  useEffect(() => {
    audioEngine.synti.setOwned(owned);
    return () => audioEngine.synti.setOwned(false);
  }, [owned]);
  const { samples } = useSamples();
  useEffect(() => { if (owned) adoptUploadedSamples(samples); }, [owned, samples]);
  useEffect(() => {
    const onPattern = (e: Event) => {
      const preset = (e as CustomEvent).detail?.preset as MpcPreset | undefined;
      if (preset === 'four' || preset === 'break' || preset === 'random') applyMpcPreset(preset);
    };
    window.addEventListener('monk:mcp-pattern', onPattern);
    return () => window.removeEventListener('monk:mcp-pattern', onPattern);
  }, []);
}
