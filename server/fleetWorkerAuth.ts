/**
 * Eigene Berechtigung des Vast-Lifecycle-Workers (Betreiber 2026-12-16).
 *
 * `POST /api/ai/fleet/worker-report` verlangt zusätzlich zur normalen API-Auth
 * das Worker-Geheimnis `AI_FLEET_WORKER_SECRET` im Header `x-fleet-worker-secret`.
 * Der Studio-Token allein reicht nicht. Fail-closed: ist das Geheimnis nicht
 * (oder zu kurz) gesetzt, wird jeder Bericht abgewiesen. Vergleich zeitkonstant
 * über SHA-256-Digests gleicher Länge.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export const FLEET_WORKER_SECRET_HEADER = 'x-fleet-worker-secret';
const MIN_SECRET_LENGTH = 32;

export type FleetWorkerAuth = { ok: true } | { ok: false; status: 401 | 503; error: string };

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function checkFleetWorkerSecret(
  provided: unknown,
  configured: string | undefined = process.env.AI_FLEET_WORKER_SECRET,
): FleetWorkerAuth {
  const secret = (configured ?? '').trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    return { ok: false, status: 503, error: 'Worker-Bericht gesperrt: AI_FLEET_WORKER_SECRET fehlt oder ist zu kurz' };
  }
  const given = typeof provided === 'string' ? provided : Array.isArray(provided) ? String(provided[0] ?? '') : '';
  if (!given || !timingSafeEqual(digest(given), digest(secret))) {
    return { ok: false, status: 401, error: 'Worker-Berechtigung fehlt oder ist falsch' };
  }
  return { ok: true };
}
