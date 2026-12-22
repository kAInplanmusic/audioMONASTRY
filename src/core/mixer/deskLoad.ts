/**
 * Titel auf das Pult legen – ein Weg für Bibliothek, Stems, Aktionsmenü und Befehle.
 * Das offene Pult (`MixerDesk`) nimmt die Anfrage an und wählt den Kanal.
 */
import type { MusicTrack } from '../../data/musicLibrary';
import type { TrackType } from '../../types';

export interface DeskLoadRequest { track: MusicTrack; /** Pultkanal 0..7; fehlt → erster freier Kanal. */ channel?: number }
/** Kanal, interner Bus und Ladeergebnis – oder ein Hinweistext, warum es nicht ging. */
export type DeskLoadResult = { channel: number; bus: TrackType; ready: Promise<boolean> } | string;
type Handler = (req: DeskLoadRequest) => DeskLoadResult;

let handler: Handler | null = null;

export function onDeskLoadTitle(fn: Handler): () => void {
  handler = fn;
  return () => { if (handler === fn) handler = null; };
}

export function loadTitleOnDesk(req: DeskLoadRequest): DeskLoadResult {
  return handler ? handler(req) : 'Das Mischpult ist nicht geöffnet.';
}

export const deskLoadMessage = (name: string, result: DeskLoadResult): string =>
  (typeof result === 'string' ? result : `${name} liegt auf Kanal ${result.channel + 1}.`);
