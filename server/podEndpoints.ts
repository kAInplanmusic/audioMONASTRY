/**
 * Pod-Adressen zur Laufzeit übernehmen (TODO 3.2, Vast-Flotte).
 *
 * Ersetzt oder setzt der Lifecycle-Worker eine Rolle fort, ändern sich Adresse, Port und
 * Zertifikat. Er meldet sie signiert an `POST /api/ai/fleet/pod-endpoints`; die App übernimmt
 * sie ohne Neustart. Quelle bleibt die Prozessumgebung (`VAST_POD_URL_<ROLLE>` …), aus der
 * `podBaseUrl()` und die Preisrechnung ohnehin bei jedem Aufruf lesen.
 *
 * Fail-closed: nur bekannte Rollen, nur https auf eine öffentliche IPv4 mit Port, und nur mit
 * einem gültigen Zertifikat für genau diese IP. Ein Bericht gilt ganz oder gar nicht.
 * Nichts wird gespeichert: nach einem Neustart fehlen die Rollen in `podEndpointStatus()`,
 * und der Worker meldet sie im nächsten Durchlauf erneut.
 */
import { createHash, X509Certificate } from 'node:crypto';
import { BlockList, isIPv4 } from 'node:net';
import tls from 'node:tls';
import { z } from 'zod';
import { POD_ROLE_IDS, type PodRoleId } from '../src/core/ai/orchestrator/podRouting';

const EndpointSchema = z.object({
  role: z.enum(POD_ROLE_IDS),
  url: z.string().max(100),
  certPem: z.string().max(8_000),
  podId: z.string().regex(/^\d{1,20}$/),
  eurPerHour: z.number().positive().max(8),
  /** Zugang Server ↔ Pods; nur im Speicher, damit er auf keinem Knoten in einer Datei liegt. */
  podToken: z.string().regex(/^[\x21-\x7e]{32,200}$/).optional(),
}).strict();
const ReportSchema = z.array(EndpointSchema).min(1).max(POD_ROLE_IDS.length);
type PodEndpoint = z.infer<typeof EndpointSchema>;

const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) {
  NON_PUBLIC.addSubnet(net, prefix);
}

const applied = new Map<PodRoleId, { fingerprint: string; certPem: string }>();
let baseCertificates: string[] | null = null;

/** Wie `endpoint_fingerprint` in scripts/vast-lifecycle-worker.py. */
function endpointFingerprint(url: string, certPem: string): string {
  return createHash('sha256').update(`${url}|${certPem}`).digest('hex').slice(0, 16);
}

/** Zertifikat des Pods oder Klartext, warum der Eintrag abgelehnt wird. */
function verifiedCertificate({ role, url, certPem }: PodEndpoint, nowMs: number): X509Certificate | string {
  const match = /^https:\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(url);
  const host = match?.[1] ?? '';
  if (!match || !isIPv4(host) || NON_PUBLIC.check(host) || Number(match[2]) < 1 || Number(match[2]) > 65_535) {
    return `${role}: Adresse ist keine https-Adresse mit öffentlicher IP und Port`;
  }
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certPem);
  } catch {
    return `${role}: Zertifikat nicht lesbar`;
  }
  if (cert.subjectAltName !== `IP Address:${host}`) return `${role}: Zertifikat gilt nicht genau für diese IP`;
  if (Date.parse(cert.validFrom) > nowMs || Date.parse(cert.validTo) <= nowMs) return `${role}: Zertifikat abgelaufen oder noch nicht gültig`;
  return cert;
}

/** Vertrauensliste = Ausgangsliste des Prozesses + aktuelle Pod-Zertifikate (alte gelten für neue Verbindungen nicht mehr). */
function trustPodCertificates(certificates: readonly string[]): void {
  baseCertificates ??= tls.getCACertificates('default');
  tls.setDefaultCACertificates([...baseCertificates, ...certificates]);
}

export type PodEndpointResult = { ok: true; roles: PodRoleId[] } | { ok: false; error: string };

/** Geprüften Bericht übernehmen. `payload` ist der signierte JSON-Text des Workers. */
export function applyPodEndpoints(payload: string, nowMs: number = Date.now()): PodEndpointResult {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return { ok: false, error: 'payload ist kein JSON' };
  }
  const parsed = ReportSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'ungültiger Bericht' };
  const next = new Map(applied);
  for (const endpoint of parsed.data) {
    const cert = verifiedCertificate(endpoint, nowMs);
    if (typeof cert === 'string') return { ok: false, error: cert };
    // Nur das geprüfte erste Zertifikat, nicht weitere PEM-Blöcke im selben Text.
    next.set(endpoint.role, { fingerprint: endpointFingerprint(endpoint.url, endpoint.certPem), certPem: cert.toString() });
  }
  trustPodCertificates([...next.values()].map((entry) => entry.certPem));
  for (const { role, url, podId, eurPerHour, podToken } of parsed.data) {
    if (podToken) process.env.AI_POD_TOKEN = podToken;
    applied.set(role, next.get(role)!);
    const name = role.toUpperCase().replace(/-/g, '_');
    process.env[`VAST_POD_URL_${name}`] = url;
    process.env[`VAST_POD_ID_${name}`] = podId;
    process.env[`VAST_POD_EUR_PER_HOUR_${name}`] = String(eurPerHour);
  }
  return { ok: true, roles: parsed.data.map((endpoint) => endpoint.role) };
}

/** Flotte ausgeschaltet: Adressen vergessen, sonst gelten gelöschte Karten als ausgefallen. */
export function clearPodEndpoints(): void {
  for (const role of applied.keys()) {
    const name = role.toUpperCase().replace(/-/g, '_');
    for (const key of ['URL', 'ID', 'EUR_PER_HOUR']) delete process.env[`VAST_POD_${key}_${name}`];
  }
  if (applied.size > 0) trustPodCertificates([]);
  applied.clear();
}

/** Rolle → Fingerabdruck der übernommenen Adresse (keine Adresse, kein Zertifikat). */
export function podEndpointStatus(): Record<string, string> {
  return Object.fromEntries([...applied].map(([role, entry]) => [role, entry.fingerprint]));
}

/** Nur für Tests. */
export function __resetPodEndpoints(): void {
  applied.clear();
  if (baseCertificates) tls.setDefaultCACertificates(baseCertificates);
  baseCertificates = null;
}
