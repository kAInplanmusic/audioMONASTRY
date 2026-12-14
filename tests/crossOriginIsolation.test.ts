import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildCrossOriginIsolationHeaders, resolveCoepMode } from '../server/crossOriginIsolation';

describe('Cross-Origin-Isolation-Header', () => {
  it('setzt COOP same-origin, COEP credentialless und CORP same-origin als Default', () => {
    expect(buildCrossOriginIsolationHeaders({})).toEqual({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
  });

  it('COEP_MODE=require-corp schaltet die strenge Variante', () => {
    expect(buildCrossOriginIsolationHeaders({ COEP_MODE: 'require-corp' })['Cross-Origin-Embedder-Policy']).toBe('require-corp');
  });

  it('unbekannte Werte fallen auf credentialless zurück', () => {
    expect(resolveCoepMode({ COEP_MODE: 'unsafe-none' })).toBe('credentialless');
  });

  it('server.ts setzt die Header in der globalen Header-Middleware', () => {
    const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/buildCrossOriginIsolationHeaders\(process\.env/);
    expect(src).toMatch(/Object\.entries\(CROSS_ORIGIN_ISOLATION\)\) res\.setHeader/);
  });
});
