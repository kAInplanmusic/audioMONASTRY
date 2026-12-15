/**
 * TODO 2.6 I3: Taktart des Projekts. Gemeinsamer Session-Zustand im mixerMONK-
 * Stand (`desk.timeSig`); nur der mixerMONK-Halter schreibt (writePluginSettings
 * ist haltergebunden). Alle Geräte lesen denselben Wert.
 */
import { readPluginSettings } from '../../utils/pluginSettings';
import { sanitizeTimeSignature, type TimeSignature } from '../audio/live/V2Metronome';
import { sanitizeTempoMap, type TempoChange } from '../audio/live/meter';

export function readProjectTimeSignature(): TimeSignature {
  const desk = (readPluginSettings('mixer') as { desk?: { timeSig?: unknown } } | null)?.desk;
  return sanitizeTimeSignature(desk?.timeSig);
}

/**
 * TODO 2.6 I4: Tempo-Map des Projekts (`desk.tempoMap`, gleicher Halter-Schutz
 * wie `desk.timeSig`). Leer = konstantes Tempo, eine Taktart.
 */
export function readProjectTempoMap(): TempoChange[] {
  const desk = (readPluginSettings('mixer') as { desk?: { tempoMap?: unknown } } | null)?.desk;
  return sanitizeTempoMap(desk?.tempoMap);
}
