/**
 * Langsame oder unbrauchbare Vast-Rechner dauerhaft merken (Betreiber 2026-12-31).
 *
 * Der Lifecycle-Worker führt die Liste auf edge-1; mit den Servern ginge sie verloren. Er tauscht sie signiert
 * mit der App aus (`POST /api/ai/fleet/host-memory`), die sie als eine Datei in R2 ablegt. Inhalt: Maschinennummer,
 * Grund, Zeitpunkt, Rolle, Frist. Keine Adressen, keine Zugänge.
 */
import { z } from 'zod';
import { r2ConfigFromEnv } from './cloud';
import { presignUrl } from './s3Presign';

const KEY = 'fleet/host-memory.json';
const DEFAULT_TTL_S = 7 * 24 * 3600; // wie BAD_HOSTS_TTL_SECONDS in scripts/vast-pods.py
const MAX_ROWS = 300;
const RowSchema = z.object({
  machineId: z.number().int().positive(),
  reason: z.string().max(200),
  at: z.number().positive(),
  role: z.string().max(20).nullable(),
  ttl: z.number().positive().max(90 * 24 * 3600).optional(),
});
const RowsSchema = z.array(RowSchema).max(MAX_ROWS);
export type HostRow = z.infer<typeof RowSchema>;

export interface HostStore { load(): Promise<unknown>; save(rows: HostRow[]): Promise<void> }

const r2Store: HostStore = {
  async load() {
    const cfg = r2ConfigFromEnv();
    if (!cfg.configured) throw new Error('R2 nicht eingerichtet');
    const res = await fetch(presignUrl(cfg, 'GET', KEY, 60), { signal: AbortSignal.timeout(8_000) });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`R2 HTTP ${res.status}`);
    return res.json();
  },
  async save(rows) {
    const res = await fetch(presignUrl(r2ConfigFromEnv(), 'PUT', KEY, 60), { method: 'PUT', body: JSON.stringify(rows), signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`R2 HTTP ${res.status}`);
  },
};

export type HostMemoryResult = { ok: true; rows: HostRow[] } | { ok: false; status: 422 | 503; error: string };

/** Liste des Workers mit der gespeicherten vereinen: je Rechner der neueste Eintrag, Abgelaufenes fällt weg. */
export async function exchangeHostMemory(payload: string, store: HostStore = r2Store, nowS = Date.now() / 1000): Promise<HostMemoryResult> {
  let raw: unknown;
  try { raw = JSON.parse(payload); } catch { return { ok: false, status: 422, error: 'payload ist kein JSON' }; }
  const sent = RowsSchema.safeParse(raw);
  if (!sent.success) return { ok: false, status: 422, error: sent.error.issues[0]?.message ?? 'ungültige Liste' };
  try {
    // Ist die gespeicherte Liste nicht lesbar, wird sie auch nicht überschrieben.
    const kept = RowsSchema.parse(await store.load());
    const merged = new Map<number, HostRow>();
    for (const row of [...kept, ...sent.data]) {
      if (row.at > nowS + 300 || nowS - row.at >= (row.ttl ?? DEFAULT_TTL_S)) continue;
      if ((merged.get(row.machineId)?.at ?? 0) <= row.at) merged.set(row.machineId, row);
    }
    const rows = [...merged.values()].sort((a, b) => b.at - a.at).slice(0, MAX_ROWS);
    const key = (list: HostRow[]) => list.map((r) => `${r.machineId}:${r.at}`).sort().join();
    if (key(rows) !== key(kept)) await store.save(rows);
    return { ok: true, rows };
  } catch (error) {
    return { ok: false, status: 503, error: `Liste nicht gespeichert: ${(error as Error).message.slice(0, 80)}` };
  }
}
