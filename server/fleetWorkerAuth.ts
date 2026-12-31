/**
 * Eigene Berechtigung des Vast-Lifecycle-Workers (Betreiber 2026-12-16).
 *
 * `POST /api/ai/fleet/worker-report` verlangt zusätzlich zur normalen API-Auth eine
 * Signatur mit dem Worker-Geheimnis `AI_FLEET_WORKER_SECRET`: Header
 * `x-fleet-worker-timestamp` (ms) und `x-fleet-worker-signature` =
 * HMAC-SHA256(`<timestamp>|<signierter Text>`), hex. Das Geheimnis selbst wird nie gesendet.
 * Signierter Text: `creditUsd` beim Guthabenbericht, `pod-endpoints|<payload>` bei
 * `POST /api/ai/fleet/pod-endpoints` (der Vorsatz verhindert, dass ein Bericht als der andere gilt).
 * `power-report|<payload>` bei `POST /api/ai/fleet/power-report`.
 * Schutz gegen Wiedereinspielen: höchstens 30 s Abweichung und je Bericht ein neuerer
 * Zeitstempel als beim zuletzt angenommenen. Der Studio-Token allein reicht nicht.
 * Fail-closed: ohne (oder mit zu kurzem) Geheimnis wird jeder Bericht abgewiesen.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const TIMESTAMP_HEADER = 'x-fleet-worker-timestamp';
const SIGNATURE_HEADER = 'x-fleet-worker-signature';
const MIN_SECRET_LENGTH = 32;
const MAX_SKEW_MS = 30_000;

export type FleetWorkerAuth = { ok: true } | { ok: false; status: 401 | 503; error: string };

let lastAcceptedAt = 0;

export function checkFleetWorkerReport(
  headers: Record<string, unknown> | undefined,
  signed: unknown,
  configured: string | undefined = process.env.AI_FLEET_WORKER_SECRET,
  nowMs: number = Date.now(),
): FleetWorkerAuth {
  const secret = (configured ?? '').trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    return { ok: false, status: 503, error: 'Worker-Bericht gesperrt: AI_FLEET_WORKER_SECRET fehlt oder ist zu kurz' };
  }
  const stamp = String(headers?.[TIMESTAMP_HEADER] ?? '');
  const signature = String(headers?.[SIGNATURE_HEADER] ?? '');
  const expected = createHmac('sha256', secret).update(`${stamp}|${String(signed)}`, 'utf8').digest();
  if (!/^\d{1,16}$/.test(stamp) || !/^[0-9a-f]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature, 'hex'), expected)) {
    return { ok: false, status: 401, error: 'Worker-Berechtigung fehlt oder ist falsch' };
  }
  const at = Number(stamp);
  if (Math.abs(nowMs - at) > MAX_SKEW_MS || at <= lastAcceptedAt) {
    return { ok: false, status: 401, error: 'Worker-Bericht veraltet oder wiederholt' };
  }
  lastAcceptedAt = at;
  return { ok: true };
}

/** Nur für Tests. */
export function __resetFleetWorkerAuth(): void {
  lastAcceptedAt = 0;
}
