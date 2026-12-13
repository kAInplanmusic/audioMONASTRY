/**
 * Portal-Worker: Cookie-Sicherheit (TODO 8 „Cookie-Sicherheit im Portal-Worker").
 * Prüft die tatsächlich gesetzten Set-Cookie-Header des Logins und die
 * Ablehnung manipulierter oder abgelaufener Sessions.
 */
import { describe, expect, it } from 'vitest';
import portalWorker from '../services/portal-worker/src/index.js';

const ENV = {
  ADMIN_USER: 'admin',
  ADMIN_PASSWORD: 'geheim',
  SESSION_SECRET: 'session-secret',
  HCLOUD_TOKEN: 'hcloud-token',
  STUDIO_ACCESS_TOKEN: 'studio-master-token',
  CLOUDFLARE_API_TOKEN: 'cf-token',
};

const worker = portalWorker as unknown as { fetch(req: Request, env: Record<string, string>, ctx: unknown): Promise<Response> };
const ctx = { waitUntil() {} };

async function login(env: Record<string, string>): Promise<Response> {
  return worker.fetch(new Request('https://portal.example/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: 'admin', pass: 'geheim' }),
  }), env, ctx);
}

function cookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

async function status(env: Record<string, string>, cookie: string): Promise<Record<string, unknown>> {
  const res = await worker.fetch(new Request('https://portal.example/api/status', { headers: { cookie } }), env, ctx);
  return res.json() as Promise<Record<string, unknown>>;
}

describe('Portal-Worker-Cookies', () => {
  it('setzt portal- und studio-Cookie mit HttpOnly, Secure, SameSite=Lax, Path=/', async () => {
    const res = await login(ENV);
    expect(res.status).toBe(200);
    const set = cookies(res);
    expect(set).toHaveLength(2);
    for (const c of set) {
      expect(c).toMatch(/; HttpOnly(;|$)/);
      expect(c).toMatch(/; Secure(;|$)/);
      expect(c).toMatch(/; SameSite=Lax(;|$)/);
      expect(c).toMatch(/; Path=\//);
      expect(c).not.toMatch(/Domain=/i);
    }
  });

  it('Session-Modus: studio-Cookie trägt ein kurzlebiges Token statt des Master-Tokens', async () => {
    const res = await login({ ...ENV, STUDIO_SESSION_MODE: 'session' });
    const studio = cookies(res).find((c) => c.startsWith('studio='))!;
    expect(studio).not.toContain(ENV.STUDIO_ACCESS_TOKEN);
    expect(studio).toMatch(/^studio=v1\.\d+\.[0-9a-f]{64};/);
    expect(studio).toContain('Max-Age=900');
  });

  it('ohne Session-Modus liegt das Master-Token im Cookie (offener Befund F-1)', async () => {
    const res = await login(ENV);
    const studio = cookies(res).find((c) => c.startsWith('studio='))!;
    expect(studio).toContain(ENV.STUDIO_ACCESS_TOKEN);
  });

  it('falsches Passwort setzt kein Cookie', async () => {
    const res = await worker.fetch(new Request('https://portal.example/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: 'admin', pass: 'falsch' }),
    }), ENV, ctx);
    expect(res.status).toBe(401);
    expect(cookies(res)).toHaveLength(0);
  });

  it('manipulierte Signatur, fremder Nutzer und Ablauf werden abgelehnt', async () => {
    const portal = cookies(await login(ENV)).find((c) => c.startsWith('portal='))!.split(';')[0];
    const value = decodeURIComponent(portal.slice('portal='.length));
    const [user, exp, sig] = value.split('.');
    const flip = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
    const enc = (v: string) => `portal=${encodeURIComponent(v)}`;
    expect(await status(ENV, enc(`${user}.${exp}.${flip}`))).toMatchObject({ locked: true });
    expect(await status(ENV, enc(`root.${exp}.${sig}`))).toMatchObject({ locked: true });
    expect(await status(ENV, enc(`${user}.${Number(exp) + 10}.${sig}`))).toMatchObject({ locked: true });
    expect(await status(ENV, enc(`${user}.${exp}.${sig.slice(0, 10)}`))).toMatchObject({ locked: true });
    expect(await status({ ...ENV, SESSION_SECRET: 'anderes' }, portal)).toMatchObject({ locked: true });
  });
});
