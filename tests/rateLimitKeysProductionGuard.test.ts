/**
 * AUDIT-2026-12-02 (MED-02): `resolveRateLimitIdentity` duplizierte die
 * Dev-No-Auth-Pruefung aus server.ts mit auskommentierter Production-Klemme
 * (`!/* isProductionEnv *\/ false`). In Production haette
 * AUDIOMONASTRY_DEV_NO_AUTH=1 die Limiter-Identitaet auf den Bypass-Schluessel
 * gesetzt. Jetzt gilt dieselbe Regel wie in server.ts: Production ignoriert
 * jede Dev-/Test-Freigabe; ohne gueltigen Token bleibt der IP-Fallback.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { resolveRateLimitIdentity } from '../server/rateLimitKeys';

const KEYS = ['NODE_ENV', 'VITEST', 'AUDIOMONASTRY_DEV_NO_AUTH', 'STUDIO_ACCESS_TOKEN'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const ipFallback = (ip: string) => `ip:${ip}`;

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('Rate-Limit-Identitaet: Production ignoriert Dev-/Test-Freigaben', () => {
  it('Production + AUDIOMONASTRY_DEV_NO_AUTH=1 + kein Token -> IP-Fallback statt Bypass', () => {
    process.env.NODE_ENV = 'production';
    process.env.AUDIOMONASTRY_DEV_NO_AUTH = '1';
    process.env.VITEST = 'true';
    delete process.env.STUDIO_ACCESS_TOKEN;
    expect(resolveRateLimitIdentity({ ip: '203.0.113.7' }, ipFallback)).toBe('ip:203.0.113.7');
  });

  it('ausserhalb Production bleibt der explizite Dev-Modus wirksam (Bypass-Schluessel)', () => {
    process.env.NODE_ENV = 'development';
    process.env.AUDIOMONASTRY_DEV_NO_AUTH = '1';
    delete process.env.VITEST;
    delete process.env.STUDIO_ACCESS_TOKEN;
    expect(resolveRateLimitIdentity({ ip: '203.0.113.7' }, ipFallback)).not.toBe('ip:203.0.113.7');
  });
});
