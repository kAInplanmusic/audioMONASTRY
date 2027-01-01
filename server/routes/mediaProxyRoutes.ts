/**
 * Same-origin-Auslieferung von R2-Objekten (`GET /api/media/r2/<key>`).
 * ====================================================================
 * Warum es diese Route gibt: Der Bucket war öffentlich (`pub-*.r2.dev`), damit
 * jede Datei per Direkt-URL erreichbar. Für die Produktion wird der Public
 * Access abgeschaltet (Gewichte, Autosaves, kommerzielle Musik liegen im selben
 * Bucket). Danach müssen Samples, Vision-Bilder und Stems über die App laufen.
 *
 * Eigenschaften:
 *  - Präfix-Whitelist (`samples/`, `uploads/`, `vision/`, `visuals/`, `stems/`),
 *    kein `..`, kein Backslash, Pfadlänge begrenzt.
 *  - Range wird durchgereicht (Audio-Seek im Browser), `206` + `Content-Range`.
 *  - `Cache-Control: private, max-age=3600` — die Datei darf im Browser-Cache
 *    liegen, nicht in Shared-Caches (token-geschützter Zugriff).
 *  - Presigned URL (300 s) nur serverseitig: die Schlüssel bleiben im Prozess.
 */
import type { Express, Request, Response } from 'express';
import { pipeUpstreamBody, startR2Fetch } from '../httpStream.ts';

/** Session-Erweiterung für Request (wird von express-session gesetzt). */
interface RequestWithSession extends Request {
  session?: { userId?: string; role?: string; [key: string]: unknown };
}

/** Nur diese Präfixe dürfen über die Route gelesen werden. */
const ALLOWED_PREFIXES = ['samples/', 'uploads/', 'vision/', 'visuals/', 'stems/', 'music/'] as const;

/** Endungen, die auch ohne Präfix (Bucket-Wurzel, Musik-Master) erlaubt sind. */
const ROOT_MEDIA_EXT = new Set([
  'mp3', 'flac', 'wav', 'aiff', 'aif', 'm4a', 'ogg', 'opus', 'mp4', 'webm', 'jpg', 'jpeg', 'png', 'webp',
]);

const MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', aiff: 'audio/aiff',
  aif: 'audio/aiff', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg',
  oga: 'audio/ogg', aac: 'audio/aac', weba: 'audio/webm',
  mp4: 'video/mp4', webm: 'video/webm', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  png: 'image/png', webp: 'image/webp', json: 'application/json', mid: 'audio/midi',
};

function mimeFor(key: string): string {
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** Schlüssel aus dem Wildcard-Parameter, dekodiert und geprüft. */
export function r2KeyFromRequest(req: Request): string {
  const raw = String((req.params as Record<string, string>)[0] ?? '');
  let key: string;
  try {
    key = decodeURIComponent(raw);
  } catch {
    return '';
  }
  return key.replace(/^\/+/, '');
}

/** Whitelist-Prüfung. Exportiert, damit der Test sie direkt abdeckt. */
export function isAllowedR2Key(key: string): boolean {
  if (!key || key.length > 512) return false;
  if (key.includes('..') || key.includes('\\') || key.startsWith('/')) return false;
  if (ALLOWED_PREFIXES.some((p) => key.startsWith(p))) return true;
  // Musik-Master liegen teils direkt in der Bucket-Wurzel — dort nur Medien.
  if (!key.includes('/')) {
    const ext = key.split('.').pop()?.toLowerCase() ?? '';
    return ROOT_MEDIA_EXT.has(ext);
  }
  return false;
}

/**
 * Per-User-ACL-Prüfung (U-3): Prüft, ob der Nutzer auf den Media-Key zugreifen darf.
 * - uploads/: User darf nur eigene Uploads lesen (oder Studio-Admin).
 * - stems/: User darf nur Stems der eigenen Session lesen.
 * - samples/, vision/, visuals/, music/: allgemein zugänglich (Studio-Token reicht).
 * 
 * Die eigentliche Owner-Prüfung gegen Supabase/lokalen Store erfolgt im Callback,
 * damit die Route keine direkten DB-Abhängigkeiten hat.
 */
export interface MediaAclCheckResult {
  allowed: boolean;
  reason?: string;
}

export type MediaAclChecker = (userId: string, userRole: string, key: string) => Promise<MediaAclCheckResult>;

/** Default-ACL: nur Präfix-Whitelist, keine User-Prüfung (Backward Compat). */
const defaultAclChecker: MediaAclChecker = async (_userId, _userRole, key) => ({
  allowed: isAllowedR2Key(key),
  reason: isAllowedR2Key(key) ? undefined : 'Pfad nicht in erlaubten Präfixen',
});

export function registerMediaProxyRoutes(app: Express, deps: { aclChecker?: MediaAclChecker } = {}): void {
  const aclChecker = deps.aclChecker ?? defaultAclChecker;
  
  app.get('/api/media/r2/*', async (req: RequestWithSession, res: Response) => {
    const key = r2KeyFromRequest(req);
    // Erst Basis-Whitelist
    if (!isAllowedR2Key(key)) {
      return res.status(404).json({ error: 'unbekannter Pfad', code: 'MEDIA_KEY_NOT_ALLOWED' });
    }
    // U-3: Per-User-ACL
    const sessionUserId = String(req.session?.userId ?? '');
    const sessionRole = String(req.session?.role ?? 'guest');
    if (sessionUserId) {
      const aclResult = await aclChecker(sessionUserId, sessionRole, key);
      if (!aclResult.allowed) {
        return res.status(403).json({ error: aclResult.reason ?? 'Zugriff verweigert', code: 'MEDIA_ACL_DENIED' });
      }
    }
    const r2 = startR2Fetch(key, req, res);
    if (!r2) {
      return res.status(503).json({ error: 'R2 nicht konfiguriert', code: 'R2_MISSING' });
    }
    try {
      const upstream = await r2.upstream;
      if (upstream.status === 404) return res.status(404).end();
      if (upstream.status === 429) {
        res.setHeader('Retry-After', '2');
        return res.status(503).json({ error: 'R2 drosselt', code: 'R2_THROTTLED' });
      }
      if (upstream.status !== 200 && upstream.status !== 206) return res.status(502).end();

      res.status(upstream.status);
      res.setHeader('Content-Type', mimeFor(key));
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      for (const [header, target] of [
        ['content-length', 'Content-Length'],
        ['content-range', 'Content-Range'],
        ['etag', 'ETag'],
        ['last-modified', 'Last-Modified'],
      ] as const) {
        const v = upstream.headers.get(header);
        if (v) res.setHeader(target, v);
      }
      if (req.method === 'HEAD' || !upstream.body) return res.end();
      pipeUpstreamBody(upstream.body, res);
      return undefined;
    } catch (e) {
      const aborted = (e as Error).name === 'AbortError';
      if (!res.headersSent) {
        return aborted
          ? res.status(504).json({ error: 'Zeitüberschreitung', code: 'MEDIA_TIMEOUT' })
          : res.status(502).json({ error: 'Datei nicht ladbar', code: 'MEDIA_FETCH_FAILED' });
      }
      return res.end();
    } finally {
      r2.clear();
    }
  });
}
