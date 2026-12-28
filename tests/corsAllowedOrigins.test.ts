/**
 * F7-Fix: Origin-Allowlist der Produktion (kein `*`) und ihr Nachweis.
 *
 * Befund am 2026-09-20: `SIGNALING_ALLOWED_ORIGINS=*` stand in der Knoten-.env,
 * der Origin-Schutz des Servers war damit AUS. Geprüft werden deshalb die Liste,
 * die `scripts/production/fleet-env.py` auf die Knoten bringt, UND ihre Wirkung
 * im Produktionsserver (fremde Origin: `origin-not-allowed`, HTTP 403).
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';

const PROD_DOMAIN = 'audiomonastry.de';
const LOCAL_TEST_ORIGIN = 'http://127.0.0.1:8123';
const FOREIGN = 'https://evil.example';

const PROVISIONED_ORIGINS = /'SIGNALING_ALLOWED_ORIGINS': f'([^']+)'/
  .exec(readFileSync('scripts/production/fleet-env.py', 'utf8'))![1]
  .replaceAll('{DOMAIN}', PROD_DOMAIN);

describe('F7: Origins, die auf die Knoten kommen', () => {
  it('sind die Produktions-Domain (mit www) und die lokale Testseite – nie `*`', () => {
    expect(PROVISIONED_ORIGINS.split(',')).toEqual([
      `https://${PROD_DOMAIN}`, `https://www.${PROD_DOMAIN}`, LOCAL_TEST_ORIGIN,
    ]);
  });
});

describe('F7: Wirkung im Produktionsserver (Rest-API)', () => {
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    process.env.NODE_ENV = 'production';
    process.env.VITEST = 'true';
    process.env.SESSION_SECRET = 'test-session-secret-for-production-suite';
    process.env.STUDIO_ACCESS_TOKEN = 'test-studio-token';
    // Produktionskonfiguration: NUR die Liste aus fleet-env.py ist
    // gesetzt (server.ts nutzt `SIGNALING_ALLOWED_ORIGINS` als Rückfall, wenn
    // `API_ALLOWED_ORIGINS` fehlt) – genau wie auf den Flottenknoten.
    delete process.env.API_ALLOWED_ORIGINS;
    process.env.SIGNALING_ALLOWED_ORIGINS = PROVISIONED_ORIGINS;
    process.env.API_RATE_LIMIT_MAX = '1000';
    const mod = await import('../server');
    server = mod.app.listen(0);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('kein Port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.SIGNALING_ALLOWED_ORIGINS;
    delete process.env.STUDIO_ACCESS_TOKEN;
  });

  it('lässt die Produktions-Domain durch', async () => {
    const res = await fetch(`${baseUrl}/api/health`, { headers: { origin: `https://${PROD_DOMAIN}` } });
    expect(res.status).toBe(200);
  });

  it('lässt die lokale Test-Origin durch (SFU-RTP-Testseite)', async () => {
    const res = await fetch(`${baseUrl}/api/health`, { headers: { origin: LOCAL_TEST_ORIGIN } });
    expect(res.status).toBe(200);
  });

  it('weist eine fremde Origin mit `origin-not-allowed` ab (403)', async () => {
    const res = await fetch(`${baseUrl}/api/health`, { headers: { origin: FOREIGN } });
    expect(res.status).toBe(403);
    const body = await res.json() as { error?: string; code?: string };
    expect(body.error).toBe('origin-not-allowed');
    expect(body.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('lässt Anfragen ohne Origin zu (curl, Lastverteiler-Probe)', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
  });
});
