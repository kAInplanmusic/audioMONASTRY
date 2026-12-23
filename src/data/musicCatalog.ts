/**
 * audioMONASTRY · Musikkatalog aus der Server-Bibliothek
 * =======================================================
 * Warum: Decks, Pads und Sprachbefehle nutzten die feste Liste in
 * `musicLibrary.ts` (`/music/*.mp3`). Diese Dateien liegen nicht im Repo und
 * nicht im Produktions-Image. Live belegt (2026-12-13): `/music/…mp3` lieferte
 * die HTML-Startseite, der Browser meldete „Unable to decode audio data“,
 * und es kam kein Ton. Die echte Bibliothek kommt vom Server (`/api/library`,
 * 434 Titel in R2 unter `/api/media/r2/music/…`).
 *
 * Diese Datei hält EINEN gemeinsamen Katalog: sobald der Server antwortet,
 * gilt ausschließlich seine Liste. Die feste Liste bleibt nur Rückfall, wenn
 * die Bibliothek nicht erreichbar ist (z. B. lokale Entwicklung mit
 * `public/music`).
 */
import { useDeferredValue, useSyncExternalStore } from 'react';
import { fetchCloudMusic, resetLibraryCache, type CloudMusicRow } from '../lib/supabaseClient';
import { splitLongTitle } from '../core/audio/titleSource';
import { SORTED_MUSIC_LIBRARY, sortMusicLibrary, type MusicTrack } from './musicLibrary';

let catalog: MusicTrack[] = SORTED_MUSIC_LIBRARY;
let source: 'static' | 'server' = 'static';
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Anzeigename „Interpret - Titel“, ohne den Interpreten doppelt zu nennen. */
export function serverRowToTrack(row: CloudMusicRow): MusicTrack {
  const artist = String(row.artist ?? '').trim() || 'Unknown';
  const title = String(row.name ?? '').trim();
  const name = !title ? artist : title.toLowerCase().startsWith(artist.toLowerCase()) ? title : `${artist} - ${title}`;
  return { id: String(row.id || row.url), name, artist, url: String(row.url), bpm: row.bpm ?? undefined,
    ...(row.duration_seconds ? { duration: Number(row.duration_seconds) } : {}), ...(String(row.id).startsWith('music-') ? { own: true } : {}) };
}

/** Übernimmt eine Serverliste (rein, testbar). Leere Liste ändert nichts. */
export function applyServerMusic(rows: readonly CloudMusicRow[]): boolean {
  const tracks = rows.filter((r) => r && typeof r.url === 'string' && r.url.length > 0).map(serverRowToTrack);
  if (tracks.length === 0) return false;
  const next = sortMusicLibrary(tracks).flatMap(splitLongTitle);
  // Unverändert: dieselbe Liste behalten, sonst zeichnet jede Aktualisierung alles neu.
  if (source === 'server' && next.length === catalog.length && next.every((t, i) => t.id === catalog[i].id && t.url === catalog[i].url && t.name === catalog[i].name && t.duration === catalog[i].duration)) return true;
  catalog = next;
  source = 'server';
  listeners.forEach((l) => l());
  return true;
}

/** Lädt die Serverliste (einmal; erneut mit `force`, z. B. nach einem Import). */
export function refreshMusicCatalog(force = false): Promise<void> {
  if (inflight && !force) return inflight;
  if (force) resetLibraryCache();
  inflight = fetchCloudMusic()
    .then((res) => {
      if (res.ok) applyServerMusic(res.data);
    })
    .catch(() => {
      // Rückfall bleibt die feste Liste.
    });
  return inflight;
}

export function getMusicCatalog(): MusicTrack[] {
  return catalog;
}

export function musicCatalogSource(): 'static' | 'server' {
  return source;
}

/** Aktuelle Liste; lädt beim ersten Aufruf die Serverbibliothek. */
export async function loadMusicCatalog(): Promise<MusicTrack[]> {
  await refreshMusicCatalog();
  return catalog;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** React-Hook: sortierter Katalog, aktualisiert sich, sobald der Server antwortet. */
export function useMusicCatalog(): MusicTrack[] {
  void refreshMusicCatalog();
  // Aufgeschoben zeichnen: Hunderte Einträge in mehreren Listen hielten sonst den UI-Thread und damit den Main-Mix an.
  return useDeferredValue(useSyncExternalStore(subscribe, getMusicCatalog, getMusicCatalog));
}

/** Nur für Tests: Ausgangszustand. */
export function resetMusicCatalogForTests(): void {
  catalog = SORTED_MUSIC_LIBRARY;
  source = 'static';
  inflight = null;
}

if (typeof window !== 'undefined') {
  window.addEventListener('monk:library-changed', () => { void refreshMusicCatalog(true); });
}
