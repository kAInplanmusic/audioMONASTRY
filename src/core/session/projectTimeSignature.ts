/**
 * TODO 2.6 I3: Taktart des Projekts. Gemeinsamer Session-Zustand im mixerMONK-
 * Stand (`desk.timeSig`); nur der mixerMONK-Halter schreibt (writePluginSettings
 * ist haltergebunden). Alle Geräte lesen denselben Wert.
 */
import { readPluginSettings } from '../../utils/pluginSettings';
import { sanitizeTimeSignature, type TimeSignature } from '../audio/live/V2Metronome';

export function readProjectTimeSignature(): TimeSignature {
  const desk = (readPluginSettings('mixer') as { desk?: { timeSig?: unknown } } | null)?.desk;
  return sanitizeTimeSignature(desk?.timeSig);
}
