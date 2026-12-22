import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectAdvisories, dependenciesFromLock, packageNameFromPath } from '../scripts/npm-audit.mjs';

/**
 * Gate-Defekt 2026-09-19: `npm audit` (npm 10.x) postet an den abgekuendigten
 * `quick`-Endpunkt und bekommt 400 - `npm run security` (und damit `npm run
 * verify`) schlug damit DAUERHAFT fuer jeden fehl. Das Audit laeuft jetzt in
 * scripts/npm-audit.mjs. Diese Tests halten fest, dass das Gate (a) Abhaengigkeiten
 * richtig liest und (b) einen Befund auch wirklich MELDET - ein Gate, das nie
 * fehlschlagen kann, ist keine Pruefung.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Sicherheits-Gate (scripts/npm-audit.mjs)', () => {
  it('liest Abhaengigkeiten aus package-lock v3 (inkl. verschachtelter und Scoped-Namen)', () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'root', version: '1.0.0' },
        'node_modules/express': { version: '4.18.2' },
        'node_modules/@scope/pkg': { version: '2.0.0' },
        'node_modules/a/node_modules/nested': { version: '3.1.0' },
        'node_modules/a/node_modules/@other/x': { version: '9.9.9' },
        'node_modules/ohne-version': {},
        // Zweite, ältere Version desselben Pakets: darf nicht verschwinden.
        'node_modules/a/node_modules/express': { version: '3.0.0' },
        'node_modules/alias': { name: 'echt', version: '1.0.0' },
      },
    });
    expect(dependenciesFromLock(lock)).toEqual({
      express: ['4.18.2', '3.0.0'],
      '@scope/pkg': ['2.0.0'],
      nested: ['3.1.0'],
      '@other/x': ['9.9.9'],
      echt: ['1.0.0'],
    });
  });

  it('leitet Paketnamen aus Lock-Pfaden ab', () => {
    expect(packageNameFromPath('node_modules/express')).toBe('express');
    expect(packageNameFromPath('node_modules/a/node_modules/@s/b')).toBe('@s/b');
    expect(packageNameFromPath('irgendwas')).toBe('');
  });

  const HIGH = { severity: 'high', title: 'Command Injection', vulnerable_versions: '<4.17.21', url: 'https://x' };
  /** Antwort je Endpunkt; zeichnet die gesendeten Bodies auf. */
  const stubRegistry = (bulk: [number, unknown], full: [number, unknown]) => {
    const bodies: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      bodies.push({ url, body: JSON.parse(init.body) });
      const [status, data] = url.endsWith('/bulk') ? bulk : full;
      return { status, text: async () => JSON.stringify(data) };
    }));
    return bodies;
  };

  it('MELDET Befunde vom bulk-Endpunkt und sendet Versionslisten', async () => {
    const bodies = stubRegistry([200, { lodash: [HIGH] }], [200, { advisories: {} }]);
    const result = await collectAdvisories({ lodash: ['4.17.20', '3.0.0'] });
    expect(result.source).toBe('bulk+full');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ module: 'lodash', severity: 'high' });
    expect(bodies.find((b) => b.url.endsWith('/bulk'))?.body).toEqual({ lodash: ['4.17.20', '3.0.0'] });
    // full kennt je Paket nur eine Version: jede Version bekommt einen eigenen Durchgang.
    expect(bodies.filter((b) => b.url.endsWith('/audits')).map((b) => b.body.requires)).toEqual([{ lodash: '4.17.20' }, { lodash: '3.0.0' }]);
  });

  it('ein leerer Endpunkt verdeckt den Befund des anderen nicht (Vereinigung, ohne Doppel)', async () => {
    const adv = { '42': { module_name: 'vite', severity: 'critical', title: 'RCE', vulnerable_versions: '<7', url: 'https://v' } };
    stubRegistry([200, {}], [200, { advisories: adv }]);
    expect((await collectAdvisories({ vite: ['6.0.0'] })).findings).toMatchObject([{ module: 'vite', severity: 'critical' }]);
    stubRegistry([200, { vite: [{ severity: 'critical', title: 'RCE', url: 'https://v' }] }], [200, { advisories: adv }]);
    expect((await collectAdvisories({ vite: ['6.0.0'] })).findings).toHaveLength(1);
  });

  it('wertet bei bulk-503 den full-Endpunkt und sagt das auch', async () => {
    stubRegistry([503, { error: 'service unavailable' }], [200, { advisories: { '42': { module_name: 'foo', severity: 'moderate', title: 'Problem', vulnerable_versions: '<2.0.0' } } }]);
    const result = await collectAdvisories({ foo: ['1.0.0'] });
    expect(result.source).toBe('full');
    expect(result.bulkStatus).toBe(503);
    expect(result.findings[0]).toMatchObject({ module: 'foo', severity: 'moderate' });
  });

  it('behauptet KEIN "gruen", wenn kein Endpunkt erreichbar ist', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 500, text: async () => 'kaputt' })),
    );

    const result = await collectAdvisories({ foo: ['1.0.0'] });
    expect(result.source).toBeNull();
    expect(result.findings).toEqual([]);
    expect(result.error).toContain('500');
  });
});
