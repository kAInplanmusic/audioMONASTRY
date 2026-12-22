import { busOfInput, deskInputs } from '../core/mixer/deskInputs';
import type { TrackType } from '../types';
import { readPluginSettings } from './pluginSettings';

/** Eingänge der acht Pultkanäle aus dem Session-Stand. */
export const currentDeskInputs = (): string[] => deskInputs(readPluginSettings<{ desk?: unknown }>('mixer')?.desk);

/** Interner Bus des Pultkanals n (1..8); freier Kanal → null. Für Sprach- und MIDI-Befehle („Kanal 3"). */
export function trackOfDeskChannel(n: number): TrackType | null {
  const bus = busOfInput(currentDeskInputs()[n - 1]);
  return bus === null ? null : `channel${bus + 1}` as TrackType;
}
