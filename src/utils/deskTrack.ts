import { DESK_TRACKS, type DeskTrack } from '../types';

/** Leitung des Pultkanals n (1..8). Für Sprach- und MIDI-Befehle („Kanal 3"). */
export const trackOfDeskChannel = (n: number): DeskTrack | null => DESK_TRACKS[n - 1] ?? null;
