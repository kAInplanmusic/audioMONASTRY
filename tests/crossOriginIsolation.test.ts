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

  it('gibt WebKit require-corp: iPhone/iPad/Safari kennen credentialless nicht und blieben stumm', () => {
    const ios = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
    for (const ua of [`${ios} Version/18.5 Mobile/15E148 Safari/604.1`, `${ios} CriOS/138.0.0.0 Mobile/15E148 Safari/604.1`,
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15']) {
      expect(resolveCoepMode({}, ua)).toBe('require-corp');
    }
    for (const ua of ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
      'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', '']) {
      expect(resolveCoepMode({}, ua)).toBe('credentialless');
    }
  });

  it('server.ts setzt die Header in der globalen Header-Middleware', () => {
    const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/buildCrossOriginIsolationHeaders\(process\.env/);
    expect(src).toMatch(/Object\.entries\(CROSS_ORIGIN_ISOLATION\)\) res\.setHeader/);
  });
});
