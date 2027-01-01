/**
 * Zwischenspeicher für `GET /api/library`: jeder Browser fragt regelmäßig nach neuen Liedern, die Antwort ist
 * mehrere hundert kB groß und käme sonst jedes Mal frisch aus Supabase. Jeder Schreibweg der App leert ihn.
 *
 * Cache-Kopplung (biblioMONK): dropLibraryCache invalidiert zusätzlich den Redis-Vector-Cache
 * (match_samples / match_audio_samples), damit semantische Suche nach Push/Sync frische Ergebnisse liefert.
 */
import { dropVectorCache } from './vectorCache.ts';

const TTL_MS = 5 * 60_000;
let kept: { at: number; payload: unknown } | null = null;
let stamp = 0;

export const libraryStamp = (): number => stamp;
export const cachedLibrary = (now = Date.now()): unknown => (kept && now - kept.at < TTL_MS ? kept.payload : null);
/** Verwirft Antworten, die vor einer zwischenzeitlichen Änderung gelesen wurden. */
export function keepLibrary(payload: unknown, asOf: number, now = Date.now()): void {
  if (asOf === stamp) kept = { at: now, payload };
}
export function dropLibraryCache(): void {
  kept = null;
  stamp += 1;
  // Fire-and-forget: Vector-Cache ebenfalls leeren (Redis oder no-op)
  void dropVectorCache().catch(() => { /* ignore */ });
}
