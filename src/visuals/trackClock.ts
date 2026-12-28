/**
 * audioMONASTRY · Taktlage des laufenden Titels für die Visuals (V4)
 * ==================================================================
 * Beim Auflegen zählt der Titel auf dem führenden Deck, nicht der Projekt-Transport: Position, Tempo und
 * Schläge kommen vom Deck. Sofort gilt das Raster des Pults (Tempo + erster Schlag); hat die Rolle `ears`
 * den Titel gehört, ersetzen ihre Schläge und Takt-Einsen das Raster. Läuft kein Deck, gilt der Transport.
 */
import type { NowPlaying } from '../core/visual/nowPlaying';
import { sessionIdentityHeaders } from '../core/session/sessionIdentity';

export interface TrackPhases { beatPhase: number; barPhase: number; bpm: number }
export interface HeardBeats { beats: readonly number[]; downbeats: readonly number[]; bpm: number }

const BEATS_PER_BAR = 4;
const frac = (x: number) => x - Math.floor(x);

/** Index der letzten Marke ≤ `at`, -1 davor. */
function lastBefore(list: readonly number[], at: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] <= at) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

/** Position zwischen zwei Marken (0..<1); vor der ersten und nach der letzten mit `period` fortgesetzt. */
function phaseIn(list: readonly number[], at: number, period: number): number {
  const i = lastBefore(list, at);
  if (i >= 0 && i < list.length - 1) return (at - list[i]) / Math.max(1e-6, list[i + 1] - list[i]);
  return frac((at - list[i < 0 ? 0 : i]) / period);
}

export function gridPhases(grid: { bpm: number; firstBeatSec: number }, at: number): { beatPhase: number; barPhase: number } {
  const beats = ((at - grid.firstBeatSec) * grid.bpm) / 60;
  return { beatPhase: frac(beats), barPhase: frac(beats / BEATS_PER_BAR) };
}

export function heardPhases(heard: HeardBeats, at: number): { beatPhase: number; barPhase: number } {
  const beat = 60 / heard.bpm;
  const beatPhase = phaseIn(heard.beats, at, beat);
  // Ohne gehörte Takt-Eins: vier Schläge ab dem ersten.
  const barPhase = heard.downbeats.length
    ? phaseIn(heard.downbeats, at, beat * BEATS_PER_BAR)
    : frac((lastBefore(heard.beats, at) + beatPhase) / BEATS_PER_BAR);
  return { beatPhase, barPhase };
}

export interface TrackClockDeps {
  /** Deck-Stand; null = keine Stimme oder angehalten. */
  deck: (side: 'L' | 'R') => { position: number; rate: number } | null;
  /** Raster des Pults für den Kanalbus. */
  grid: (bus: string) => { bpm: number; firstBeatSec: number } | null;
  fetchImpl?: typeof fetch;
}

export interface TrackClock {
  /** Je Bild aufrufen; null = kein Deck läuft oder kein Raster bekannt. */
  phases(np: NowPlaying | null): TrackPhases | null;
}

export function createTrackClock(deps: TrackClockDeps): TrackClock {
  const fetchImpl = deps.fetchImpl ?? (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
  let url: string | null = null;
  let heard: HeardBeats | null = null;

  const listen = (next: string) => {
    url = next;
    heard = null;
    // Titelteile langer Sets (`#teil=2/7`) haben eine eigene Zeitachse; dort bleibt das Raster des Pults.
    if (!fetchImpl || next.includes('#')) return;
    void fetchImpl('/api/visual/track-beats', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...sessionIdentityHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ url: next }),
    }).then(async (res) => {
      if (!res.ok) return;
      const body = (await res.json()) as { ok?: boolean } & HeardBeats;
      if (url === next && body.ok && Array.isArray(body.beats) && Array.isArray(body.downbeats) && body.bpm > 0) heard = body;
    }).catch(() => { /* Raster des Pults bleibt */ });
  };

  return {
    phases(np) {
      if (!np?.deck || !np.url) return null;
      const deck = deps.deck(np.deck);
      if (!deck) return null;
      if (np.url !== url) listen(np.url);
      if (heard) return { ...heardPhases(heard, deck.position), bpm: heard.bpm * deck.rate };
      const grid = np.bus ? deps.grid(np.bus) : null;
      return grid && grid.bpm > 0 ? { ...gridPhases(grid, deck.position), bpm: grid.bpm * deck.rate } : null;
    },
  };
}
