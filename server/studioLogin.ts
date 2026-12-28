/**
 * audioMONASTRY · Studio-Anmeldung direkt am App-Server
 * ======================================================
 * Warum: Das `studio`-Cookie setzte früher nur der Cloudflare-Portal-Worker
 * (`POST /api/login`, 2026-12-28 gelöscht). Seit der Umstellung auf audiomonastry.de mit Hetzner-DNS
 * hat der Worker keine Route mehr. Live belegt (Generalprobe 2026-12-13): Die
 * Oberfläche lud, aber jede API-Anfrage und die Signalisierung endeten mit 401
 * „unauthorized“. Niemand wurde Halter von mixerMONK, kein Plugin ließ sich
 * übernehmen. Mit gesetztem Cookie war derselbe Browser sofort Halter.
 *
 * Diese Datei stellt deshalb am App-Server selbst bereit:
 *   GET  /login   → schlichte Anmeldeseite (ohne Skript, ohne Fremdressource)
 *   POST /login   → prüft den Studio-Zugang, setzt ein kurzlebiges, signiertes
 *                   Session-Cookie (`v1.<exp>.<sub>.<hmac>`, nie den
 *                   Master-Token) und leitet zurück ins Studio
 *   GET  /logout  → löscht das Cookie
 * und eine Weiche, die HTML-Seitenaufrufe ohne gültigen Zugang auf /login
 * umleitet. Skripte, Bilder und /api bleiben davon unberührt (die API hat
 * ihre eigene 401-Prüfung).
 *
 * Jede Anmeldung bekommt eine eigene zufällige Kennung (`sub`). Der Server
 * nutzt sie als Nutzeridentität der Signalisierung (DB-003). So bleiben vier
 * Browser vier getrennte Nutzer, obwohl alle denselben Zugang eintippen.
 * Der Name dazu ist nur Anzeige; er liegt in einem eigenen, lesbaren Cookie und
 * füllt das Feld beim nächsten Mal vor.
 */
import { randomBytes } from 'node:crypto';
import express from 'express';
import { STUDIO_NAME_COOKIE, cleanStudioName, studioNameFromCookies } from '../src/core/session/studioName';
import type { Express, Request, Response, NextFunction, RequestHandler } from 'express';

export interface StudioLoginDeps {
  /** Ist die Anfrage bereits angemeldet (Master-Token oder gültige Session)? */
  isAuthenticated: (req: Request) => Promise<boolean>;
  /** Konstantzeit-Vergleich mit dem Master-Token. */
  checkAccessToken: (candidate: string) => boolean;
  /** Signiert ein Session-Token; `null`, wenn kein SESSION_SECRET vorliegt. */
  signSession: (opts: { ttlS: number; sub: string }) => Promise<string | null>;
  /** Anmeldung abgeschaltet (Dev-/Test-Modus ohne Token oder fehlender Token). */
  disabled: boolean;
  /** Secure-Flag am Cookie (Produktion hinter TLS). Ohne: nur lokale Entwicklung, dort nie über ein fremdes Netz anmelden. */
  secureCookie: boolean;
  ttlS?: number;
  now?: () => number;
  /** Rechtslinks auf der Anmeldeseite; im Privatmodus aus. */
  legalLinks?: boolean;
}

export const STUDIO_LOGIN_DEFAULT_TTL_S = 12 * 60 * 60;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

/** Pfade, die ohne Anmeldung als Seite erreichbar bleiben. */
const PUBLIC_PAGE_PATHS = new Set(['/login', '/logout', '/impressum', '/datenschutz']);

/** Nur interne, relative Ziele zulassen (kein offener Redirect). */
export function safeNextPath(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  if (value.startsWith('/login') || value.startsWith('/logout')) return '/';
  if (/[\r\n]/.test(value)) return '/';
  return value.slice(0, 512);
}

/** Ist das ein Seitenaufruf (HTML), den die Weiche schützen soll? */
export function isGuardedPageRequest(req: Pick<Request, 'method' | 'path' | 'headers'>): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const p = req.path;
  if (PUBLIC_PAGE_PATHS.has(p)) return false;
  if (p.startsWith('/api/') || p === '/api') return false;
  // Dateien mit Endung (Skripte, Bilder, Worklets, Modelle) sind keine Seiten.
  // Ausnahme: index.html selbst.
  const last = p.split('/').pop() ?? '';
  if (last.includes('.') && last !== 'index.html') return false;
  const accept = String(req.headers?.accept ?? '');
  // Browser-Navigation schickt text/html. Ohne Accept (curl) ebenfalls schützen.
  return accept === '' || accept.includes('text/html') || accept.includes('*/*');
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/** Internet Explorer (alle Versionen): lädt keine Module, das Studio bliebe dort eine leere Seite. */
export function isInternetExplorer(userAgent: string): boolean {
  return /\b(?:MSIE |Trident\/)/.test(userAgent);
}

/** Hinweis statt Anmeldung; bewusst nur altes HTML und CSS, damit ihn auch der Internet Explorer zeigt. */
export function renderUnsupportedBrowserPage(): string {
  return `<!doctype html>
<html lang="de"><head><meta charset="utf-8">
<meta name="robots" content="noindex">
<title>audioMONASTRY · Browser nicht unterstützt</title>
<style>body{margin:0;background:#07070a;color:#e8e6f0;font:16px/1.5 sans-serif}div{max-width:480px;margin:80px auto;padding:0 24px}</style>
</head><body><div>
<h1>audioMONASTRY</h1>
<p>Internet Explorer wird nicht unterstützt: Ihm fehlen die Audio-Funktionen, die das Studio braucht.</p>
<p>Bitte Chrome, Edge, Firefox, Safari oder Opera in einer aktuellen Version verwenden.</p>
</div></body></html>`;
}

export function renderLoginPage(opts: { next: string; error?: string; legalLinks?: boolean; name?: string }): string {
  const error = opts.error
    ? `<p class="err" role="alert">${escapeHtml(opts.error)}</p>`
    : '';
  const name = cleanStudioName(opts.name);
  return `<!doctype html>
<html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>audioMONASTRY · Anmelden</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#07070a;color:#e8e6f0;font:16px/1.5 system-ui,sans-serif}
main{width:min(92vw,380px);padding:32px;border:1px solid #2a2836;border-radius:14px;background:#0f0e15}
h1{margin:0 0 4px;font-size:22px;letter-spacing:.08em}
p.sub{margin:0 0 24px;color:#9a97ab;font-size:13px}
label{display:block;font-size:13px;color:#b9b6c8;margin-bottom:6px}
#name{margin-bottom:16px}
input{box-sizing:border-box;width:100%;padding:12px;border-radius:8px;border:1px solid #3a3848;background:#15141d;color:#fff;font-size:16px}
button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:8px;background:#7c5cff;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
.err{color:#ff7a7a;font-size:14px}
footer{margin-top:20px;font-size:12px;color:#77748a;text-align:center}
footer a{color:#9a97ab}
</style></head>
<body><main>
<h1>audioMONASTRY</h1>
<p class="sub">Studio betreten</p>
${error}
<form method="post" action="/login">
<input type="hidden" name="next" value="${escapeHtml(opts.next)}">
<label for="name">Dein Name (sehen die anderen)</label>
<input id="name" name="name" type="text" maxlength="24" autocomplete="username" autocapitalize="words" spellcheck="false" value="${escapeHtml(name)}" required${name ? '' : ' autofocus'}>
<label for="token">Studio-Zugang</label>
<input id="token" name="token" type="password" autocomplete="current-password" required${name ? ' autofocus' : ''}>
<button type="submit">Anmelden</button>
</form>
${opts.legalLinks === false ? '' : '<footer><a href="/impressum">Impressum</a> · <a href="/datenschutz">Datenschutz</a></footer>'}
</main></body></html>`;
}

/**
 * Login-CSRF: eine fremde Seite darf den Browser nicht unbemerkt an diesem Studio anmelden.
 * `Sec-Fetch-Site` setzt der Browser selbst; ältere Browser schicken nur `Origin`.
 */
function isCrossSiteForm(req: Request): boolean {
  const site = req.get('sec-fetch-site');
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = req.get('origin');
  if (!origin || origin === 'null') return false;
  try {
    return new URL(origin).hostname !== req.hostname;
  } catch {
    return true;
  }
}

function cookieHeader(value: string, maxAgeS: number, secure: boolean): string {
  return `studio=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`;
}

/** Bewusst ohne HttpOnly: Der Browser braucht den Namen als Schlüssel der persönlichen Einstellungen. */
function nameCookieHeader(name: string, secure: boolean): string {
  return `${STUDIO_NAME_COOKIE}=${encodeURIComponent(name)}; Path=/; SameSite=Lax; Max-Age=31536000${secure ? '; Secure' : ''}`;
}

/**
 * Liefert die Sperre für den SPA-Rückfall zurück: Er antwortet auf JEDEN unbekannten Pfad mit der App-Hülle,
 * auch auf erfundene Dateinamen, die die Seiten-Weiche nicht als Seite erkennt.
 */
export function registerStudioLoginRoutes(app: Express, deps: StudioLoginDeps): RequestHandler {
  const ttlS = Math.max(60, Math.floor(deps.ttlS ?? STUDIO_LOGIN_DEFAULT_TTL_S));
  const now = deps.now ?? Date.now;
  const failures = new Map<string, { count: number; since: number }>();

  const blocked = (ip: string): boolean => {
    const entry = failures.get(ip);
    if (!entry) return false;
    if (now() - entry.since > FAILURE_WINDOW_MS) {
      failures.delete(ip);
      return false;
    }
    return entry.count >= MAX_FAILURES;
  };
  const noteFailure = (ip: string): void => {
    const entry = failures.get(ip);
    if (!entry || now() - entry.since > FAILURE_WINDOW_MS) failures.set(ip, { count: 1, since: now() });
    else entry.count += 1;
    if (failures.size > 10_000) failures.clear();
  };

  const sendPage = (res: Response, status: number, next: string, name: string, error?: string): void => {
    res.status(status);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderLoginPage({ next, error, name, legalLinks: deps.legalLinks }));
  };

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!isInternetExplorer(req.get('user-agent') ?? '') || !(req.path === '/login' || isGuardedPageRequest(req))) { next(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).type('html').send(renderUnsupportedBrowserPage());
  });

  app.get('/login', async (req, res) => {
    const next = safeNextPath(req.query?.next);
    if (!deps.disabled && (await deps.isAuthenticated(req))) {
      res.redirect(303, next);
      return;
    }
    sendPage(res, 200, next, studioNameFromCookies(req.headers.cookie));
  });

  app.post('/login', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    const next = safeNextPath(req.body?.next);
    if (deps.disabled) {
      res.redirect(303, next);
      return;
    }
    const name = cleanStudioName(req.body?.name);
    if (isCrossSiteForm(req)) {
      sendPage(res, 403, next, name, 'Bitte direkt auf dieser Seite anmelden.');
      return;
    }
    const ip = String(req.ip ?? req.socket?.remoteAddress ?? 'unknown');
    if (blocked(ip)) {
      res.setHeader('Retry-After', String(Math.ceil(FAILURE_WINDOW_MS / 1000)));
      sendPage(res, 429, next, name, 'Zu viele Fehlversuche. Bitte in 15 Minuten erneut versuchen.');
      return;
    }
    const candidate = String(req.body?.token ?? '').trim();
    if (!candidate || !deps.checkAccessToken(candidate)) {
      noteFailure(ip);
      sendPage(res, 401, next, name, 'Der Studio-Zugang stimmt nicht.');
      return;
    }
    failures.delete(ip);
    const session = await deps.signSession({ ttlS, sub: randomBytes(12).toString('hex') });
    if (!session) {
      // Ohne SESSION_SECRET kein kurzlebiges Token. Den Master-Token ins Cookie
      // zu legen, wäre der alte Befund F-1 (dauerhafter Zugang im Browser).
      sendPage(res, 503, next, name, 'Der Server ist nicht vollständig eingerichtet (SESSION_SECRET fehlt).');
      return;
    }
    const cookies = [cookieHeader(session, ttlS, deps.secureCookie)];
    if (name) cookies.push(nameCookieHeader(name, deps.secureCookie));
    res.setHeader('Set-Cookie', cookies);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(303, next);
  });

  app.get('/logout', (_req, res) => {
    res.setHeader('Set-Cookie', cookieHeader('', 0, deps.secureCookie));
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(303, '/login');
  });

  // Weiche: Seitenaufrufe ohne Zugang landen auf /login (mit Rücksprungziel).
  const requireLogin: RequestHandler = async (req, res, next) => {
    if (deps.disabled) return next();
    if (await deps.isAuthenticated(req)) return next();
    res.setHeader('Cache-Control', 'no-store');
    const target = safeNextPath(req.originalUrl);
    res.redirect(302, target === '/' ? '/login' : `/login?next=${encodeURIComponent(target)}`);
  };
  app.use((req: Request, res: Response, next: NextFunction) => (isGuardedPageRequest(req) ? requireLogin(req, res, next) : next()));
  return requireLogin;
}
