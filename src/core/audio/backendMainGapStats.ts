/**
 * TODO 3.1: Lücken je Backend-Main-Quelle für perforMONK.
 * Der Server zählt je Block und Spur fehlende Samples (`missingSamplesByTrack`,
 * `server/backendMainMixer.ts`) und hängt sie als `missingByTrack` an die
 * Chunk-Metadaten des Main-Transports (nur an ticketgeprüfte Empfänger der
 * Session). Hier werden sie je Quelle kumuliert – reiner Anzeigezustand im
 * Speicher, nichts auf dem Gerät.
 */
export interface BackendMainGapStat { id: string; missingSamples: number; blocksWithGap: number }

/** Server: Map → schlankes JSON-Objekt (nur endliche, nicht-negative Ganzzahlen). */
export function encodeMissingByTrack(map: ReadonlyMap<string, number> | Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!map) return out;
  const entries = map instanceof Map ? [...map.entries()] : Object.entries(map);
  for (const [id, n] of entries) if (Number.isFinite(n) && n >= 0) out[id.slice(0, 64)] = Math.floor(n);
  return out;
}

const totals = new Map<string, { missingSamples: number; blocksWithGap: number }>();

/** Client: Chunk-Metadaten aufnehmen; unbekannte/ungültige Felder werden ignoriert. */
export function recordBackendMainGaps(meta: unknown): void {
  const m = (meta as { missingByTrack?: unknown } | null)?.missingByTrack;
  if (!m || typeof m !== 'object') return;
  for (const [id, raw] of Object.entries(m as Record<string, unknown>)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) continue;
    let t = totals.get(id);
    if (!t) { t = { missingSamples: 0, blocksWithGap: 0 }; totals.set(id, t); }
    t.missingSamples += raw;
    if (raw > 0) t.blocksWithGap++;
  }
}

/** Kumulierte Lücken je Quelle (sortiert nach Quell-ID). */
export function backendMainGapStats(): BackendMainGapStat[] {
  return [...totals.keys()].sort().map((id) => ({ id, ...totals.get(id)! }));
}

/** Nur für Tests. */
export function resetBackendMainGapStats(): void { totals.clear(); }
