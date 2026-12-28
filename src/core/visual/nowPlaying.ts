/**
 * audioMONASTRY · VisualMONK – „läuft gerade" (Künstler, Titel, Tonart des Mixer-Decks im Main)
 * =============================================================================================
 * Reiner In-Memory-Zwischenspeicher ohne Browser-Speicher: mixerMONK veröffentlicht, welcher Titel gerade führt
 * (Master-Deck bzw. erstes aktives Deck); der Visual-Regisseur (Browser-Hook und Pod-Brücke) liest nur mit.
 * Kein Bedienelement, keine Rückwirkung auf den Mixer. Die Tonart kommt bevorzugt als Camelot aus `trackAnalysis`.
 */
export interface NowPlaying {
  artist: string;
  title: string;
  /** Camelot („8A") aus der Analyse; leer, wenn unbekannt. */
  key: string;
  /** Titel-URL, Deck und Kanalbus: daraus liest `visuals/trackClock.ts` die Taktlage des laufenden Titels. */
  url?: string;
  deck?: 'L' | 'R';
  bus?: string;
}

let current: NowPlaying | null = null;
const listeners = new Set<(value: NowPlaying | null) => void>();

const same = (a: NowPlaying | null, b: NowPlaying | null) =>
  a === b || (!!a && !!b && a.artist === b.artist && a.title === b.title && a.key === b.key
    && a.url === b.url && a.deck === b.deck && a.bus === b.bus);

export function setNowPlaying(next: NowPlaying | null): void {
  if (same(current, next)) return;
  current = next;
  for (const fn of [...listeners]) fn(current);
}

export const getNowPlaying = (): NowPlaying | null => current;

export function subscribeNowPlaying(fn: (value: NowPlaying | null) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
