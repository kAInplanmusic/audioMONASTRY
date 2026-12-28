import { describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  isGuardedPageRequest,
  registerStudioLoginRoutes,
  renderLoginPage,
  safeNextPath,
} from '../server/studioLogin';
import { signStudioSession, verifyStudioSession } from '../src/core/session/studioSession';

const MASTER = 'master-token-0123456789abcdef';
const SECRET = 'session-secret-0123456789abcdef';

async function startApp(opts: { disabled?: boolean; secret?: string } = {}) {
  const app = express();
  const secret = opts.secret ?? SECRET;
  registerStudioLoginRoutes(app, {
    disabled: Boolean(opts.disabled),
    secureCookie: true,
    ttlS: 3600,
    checkAccessToken: (c) => c === MASTER,
    signSession: async ({ ttlS, sub }) => (secret ? signStudioSession(secret, { ttlS, sub }) : null),
    isAuthenticated: async (req) => {
      const m = String(req.headers.cookie ?? '').match(/(?:^|;\s*)studio=([^;]+)/);
      const t = m ? decodeURIComponent(m[1]) : '';
      return t === MASTER || (t !== '' && (await verifyStudioSession(t, secret)));
    },
  });
  app.get('*', (_req, res) => res.type('html').send('<div id="root"></div>'));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const form = (body: Record<string, string>) => ({
  method: 'POST',
  redirect: 'manual' as const,
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body).toString(),
});

describe('studioLogin', () => {
  it('zeigt dem Internet Explorer einen Hinweis statt Anmeldung oder leerer Seite, auch mit gültigem Zugang', async () => {
    const app = await startApp();
    const get = (path: string, ua: string, cookie = '') => fetch(`${app.base}${path}`, { redirect: 'manual', headers: { 'user-agent': ua, accept: 'text/html', cookie } });
    try {
      for (const ua of ['Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko', 'Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.2; Trident/6.0)']) {
        for (const [path, cookie] of [['/', ''], ['/login', ''], ['/', `studio=${MASTER}`]]) {
          const res = await get(path, ua, cookie);
          expect(res.status).toBe(200);
          const html = await res.text();
          expect(html).toContain('Internet Explorer wird nicht unterstützt');
          expect(html).not.toMatch(/<script|<form/);
        }
      }
      const edge = await get('/login', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0');
      expect(await edge.text()).toContain('<form');
    } finally { await app.close(); }
  });

  it('nimmt keine Anmeldung von einer fremden Seite an (Login-CSRF)', async () => {
    const app = await startApp();
    const login = async (headers: Record<string, string>) => {
      const init = form({ token: MASTER, name: 'Test' });
      const res = await fetch(`${app.base}/login`, { ...init, headers: { ...init.headers, ...headers } });
      return [res.status, Boolean(res.headers.get('set-cookie'))];
    };
    try {
      expect(await login({ 'sec-fetch-site': 'cross-site' })).toEqual([403, false]);
      expect(await login({ 'sec-fetch-site': 'same-site' })).toEqual([403, false]);
      expect(await login({ origin: 'https://fremd.example' })).toEqual([403, false]);
      expect(await login({ 'sec-fetch-site': 'same-origin' })).toEqual([303, true]);
      expect(await login({ origin: app.base })).toEqual([303, true]);
      expect(await login({ origin: 'null' })).toEqual([303, true]);
      expect(await login({})).toEqual([303, true]);
    } finally {
      await app.close();
    }
  });

  it('leitet Seitenaufrufe ohne Zugang auf /login um', async () => {
    const app = await startApp();
    try {
      const root = await fetch(`${app.base}/`, { redirect: 'manual', headers: { accept: 'text/html' } });
      expect(root.status).toBe(302);
      expect(root.headers.get('location')).toBe('/login');
      const out = await fetch(`${app.base}/master-out`, { redirect: 'manual', headers: { accept: 'text/html' } });
      expect(out.headers.get('location')).toBe('/login?next=%2Fmaster-out');
      const asset = await fetch(`${app.base}/assets/app-abc.js`, { redirect: 'manual' });
      expect(asset.status).toBe(200);
      const page = await fetch(`${app.base}/login`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('name="token"');
    } finally {
      await app.close();
    }
  });

  it('setzt bei richtigem Zugang ein signiertes Session-Cookie, nie den Master-Token', async () => {
    const app = await startApp();
    try {
      const res = await fetch(`${app.base}/login`, form({ token: MASTER, next: '/master-out' }));
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('/master-out');
      const cookie = res.headers.get('set-cookie') ?? '';
      expect(cookie).toMatch(/^studio=v1\./);
      expect(cookie).not.toContain(MASTER);
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=Lax');
      const value = decodeURIComponent(cookie.split(';')[0].slice('studio='.length));
      expect(await verifyStudioSession(value, SECRET)).toBe(true);
      const root = await fetch(`${app.base}/`, { redirect: 'manual', headers: { cookie: `studio=${encodeURIComponent(value)}` } });
      expect(root.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('gibt jeder Anmeldung eine eigene Nutzerkennung', async () => {
    const app = await startApp();
    try {
      const a = (await fetch(`${app.base}/login`, form({ token: MASTER }))).headers.get('set-cookie') ?? '';
      const b = (await fetch(`${app.base}/login`, form({ token: MASTER }))).headers.get('set-cookie') ?? '';
      const sub = (c: string) => decodeURIComponent(c.split(';')[0]).split('.').slice(2, -1).join('.');
      expect(sub(a)).toMatch(/^[0-9a-f]{24}$/);
      expect(sub(a)).not.toBe(sub(b));
    } finally {
      await app.close();
    }
  });

  it('lehnt falschen Zugang ab und sperrt nach zehn Fehlversuchen', async () => {
    const app = await startApp();
    try {
      for (let i = 0; i < 10; i += 1) {
        const res = await fetch(`${app.base}/login`, form({ token: 'falsch' }));
        expect(res.status).toBe(401);
        expect(res.headers.get('set-cookie')).toBeNull();
      }
      const locked = await fetch(`${app.base}/login`, form({ token: MASTER }));
      expect(locked.status).toBe(429);
      expect(locked.headers.get('set-cookie')).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('legt ohne SESSION_SECRET kein Cookie an (kein Master-Token im Browser)', async () => {
    const app = await startApp({ secret: '' });
    try {
      const res = await fetch(`${app.base}/login`, form({ token: MASTER }));
      expect(res.status).toBe(503);
      expect(res.headers.get('set-cookie')).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('lässt im Dev-/Testmodus ohne Token alles durch', async () => {
    const app = await startApp({ disabled: true });
    try {
      const root = await fetch(`${app.base}/`, { redirect: 'manual', headers: { accept: 'text/html' } });
      expect(root.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('erlaubt nur interne Rücksprungziele', () => {
    expect(safeNextPath('/master-out')).toBe('/master-out');
    expect(safeNextPath('//evil.example')).toBe('/');
    expect(safeNextPath('https://evil.example')).toBe('/');
    expect(safeNextPath('/\\evil.example')).toBe('/');
    expect(safeNextPath('/login')).toBe('/');
    expect(safeNextPath(undefined)).toBe('/');
  });

  it('schützt nur Seiten, nicht API oder Dateien', () => {
    const req = (path: string, accept = 'text/html', method = 'GET') => ({ path, method, headers: { accept } }) as never;
    expect(isGuardedPageRequest(req('/'))).toBe(true);
    expect(isGuardedPageRequest(req('/index.html'))).toBe(true);
    expect(isGuardedPageRequest(req('/api/health'))).toBe(false);
    expect(isGuardedPageRequest(req('/socket.io/'))).toBe(true);
    expect(isGuardedPageRequest(req('/worklets/a.js'))).toBe(false);
    expect(isGuardedPageRequest(req('/impressum'))).toBe(false);
    expect(isGuardedPageRequest(req('/', 'text/html', 'POST'))).toBe(false);
  });

  it('rendert die Anmeldeseite ohne Skript und ohne Fremdressource und maskiert Eingaben', () => {
    const html = renderLoginPage({ next: '/"><script>x</script>', error: '<b>' });
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).toContain('&lt;b&gt;');
  });

  it('merkt sich den Namen getrennt vom Zugang und füllt ihn sicher vor', async () => {
    const app = await startApp();
    try {
      const res = await fetch(`${app.base}/login`, form({ token: MASTER, name: ' "><b>Jörg ' }));
      const [session, name] = res.headers.getSetCookie();
      expect(session).toMatch(/^studio=v1\..*HttpOnly/);
      expect(name).toMatch(/^studio-name=/);
      expect(name).not.toContain('HttpOnly');
      const page = await (await fetch(`${app.base}/login`, { headers: { cookie: name.split(';')[0] } })).text();
      expect(page).toContain('value="&quot;&gt;&lt;b&gt;Jörg"');
      const wrong = await fetch(`${app.base}/login`, form({ token: 'falsch', name: 'Jörg' }));
      expect(wrong.status).toBe(401);
      expect(wrong.headers.getSetCookie()).toEqual([]);
      expect(await wrong.text()).toContain('value="Jörg"');
    } finally {
      await app.close();
    }
  });
});
