import type { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import { speakerFirIds, speakerFirKey, speakerSettings } from '../src/core/dsp/speakerSettings';
import type { SpeakerOutput } from './backendMainTransport';

/**
 * Stand des Lautsprecher-Ausgangs (dspMONK `output`) für das PA-Gerät. Er gilt unabhängig vom
 * Modus von dspMONK: Schaltet jemand das Plugin aus, bekäme eine Aktivbox sonst plötzlich
 * ungefilterten Ton. Aus- und eingeschaltet wird er nur über seinen eigenen Schalter.
 */
export function speakerOutputState(session: Pick<AuthoritativeSession, 'getPluginSettings' | 'storeAll'>): SpeakerOutput {
  const entry = session.getPluginSettings('dsp'), settings = entry?.settings.output ?? null;
  return {
    version: entry?.revision ?? 0, settings, files: speakerFirIds(speakerSettings(settings)),
    file: (id) => session.storeAll()[speakerFirKey(id)] ?? null,
  };
}
