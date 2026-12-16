import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolveR2Config } from './r2Config.ts';
import { presignUrl } from './s3Presign.ts';

/**
 * Upstream-Body (R2) an die Antwort streamen — ohne den Prozess zu riskieren.
 *
 * PROD-BEFUND 2026-11-05: `Readable.fromWeb(body).pipe(res)` hat keinen
 * 'error'-Handler. Bricht der Client mitten im Stream ab (Tab zu, `video`-Seek,
 * Netz weg), feuert `res.on('close')` den AbortController der Route; der
 * Upstream-Body endet dann mit `AbortError`, das Readable emittiert 'error' —
 * unbehandelt, und Node beendet den GESAMTEN Prozess. Gemessen an
 * `node dist/server.cjs`: eine einzige abgebrochene Range-Anfrage auf
 * `/api/ai/vision/bank/m01a` beendete den Server (erst `Connection reset`,
 * danach `Connection refused` auf allen Routen inkl. `/api/health`).
 *
 * Deshalb hier: 'error' wird abgefangen und beendet nur diese eine Antwort,
 * und beim Schliessen der Antwort wird der Lese-Strom abgeraeumt. Der Aufrufer
 * bekommt `false`, wenn der Body fehlte (dann hat der Helfer `res.end()` schon
 * erledigt) — sonst `true`, damit die Route weiss, dass sie fertig ist.
 */
export function pipeUpstreamBody(
  body: ReadableStream<Uint8Array> | null | undefined,
  res: ServerResponse,
): boolean {
  if (!body) {
    res.end();
    return false;
  }

  const stream = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);

  // Ein Fehler im Lese-Strom ist ein Client-/Netz-Ereignis, kein Prozess-Notfall.
  stream.on('error', () => {
    if (!res.writableEnded) res.destroy();
  });
  // Antwort zu (Client weg, Timeout): Lese-Strom freigeben, damit der
  // AbortController den Upstream nicht ewig offen haelt.
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  // `pipe` schliesst `res` am Ende; ein Fehler kommt ueber den Handler oben.
  stream.pipe(res);
  return true;
}

/** Laufende, abbrechbare R2-GET-Anfrage (Range wird durchgereicht). */
export interface R2UpstreamFetch {
  upstream: Promise<Response>;
  /** Zeitüberschreitungs-Timer räumen (im `finally` der Route aufrufen). */
  clear: () => void;
}

/**
 * Gemeinsamer Anfang der R2-Proxy-Routen (`/api/media/r2/*`, Vision-Bank):
 * 5-Minuten-Presign für GET, 20-s-Zeitlimit, Abbruch beim Schließen der
 * Antwort, Range-Header des Clients durchreichen. `null`, wenn R2 nicht
 * vollständig konfiguriert ist (die Route antwortet dann selbst mit 503).
 */
export function startR2Fetch(key: string, req: IncomingMessage, res: ServerResponse): R2UpstreamFetch | null {
  const cfg = resolveR2Config(process.env);
  if (!cfg.configured || !cfg.hasCredentials) return null;
  const signed = presignUrl(
    {
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      region: cfg.region,
    },
    'GET',
    key,
    300,
  );
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20_000);
  res.on('close', () => abort.abort());
  const range = String(req.headers?.range ?? '');
  const upstream = fetch(signed, {
    signal: abort.signal,
    headers: range ? { Range: range } : undefined,
  });
  return { upstream, clear: () => clearTimeout(timer) };
}
