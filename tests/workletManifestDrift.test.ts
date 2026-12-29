/**
 * AUDIT-2026-12-02 · Worklet-Zähl- und Integritäts-Drift
 * ======================================================
 * Befund: README nannte 16 Prozessoren, `public/plugin-manifest.json` 15 (davon
 * `it-synth-processor` ohne Quelldatei - der Loader registrierte bei jedem Start
 * einen Durchreich-Dummy), der Quellordner enthält 17. Die `hash`-Felder waren
 * Platzhalter, die niemand prüfte.
 *
 * Dieser Wächter hält die drei Quellen zusammen:
 *   - jeder Manifest-Eintrag zeigt auf eine vorhandene Quelle,
 *   - jede Quelle ist entweder im Manifest oder ausdrücklich als
 *     direkt geladenes Modul geführt (mit dem Modul, das sie lädt),
 *   - keine vorgetäuschten Integritätswerte im Manifest.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const sources = readdirSync(resolve(root, 'src/audio/worklets'))
  .filter((f) => f.endsWith('.ts'))
  .map((f) => f.replace(/\.ts$/, ''));
const manifest = JSON.parse(readFileSync(resolve(root, 'public/plugin-manifest.json'), 'utf8')) as {
  worklets: Array<{ id: string; url: string; hash?: string }>;
};

/** Worklets, die ihr Modul selbst per addModule lädt (nicht über das Manifest). */
const DIRECT_LOADED: Record<string, string> = {
  v2SinkProcessor: 'src/core/audio/backends/V2LiveSink.ts',
  captureTapProcessor: 'src/core/capture/audioCapture.ts',
  speakerProcessor: 'src/core/transport/speakerOutput.ts',
  virtualBinauralMonitorProcessor: 'src/audio/spatial/localBinauralMonitor.ts',
};

const fileOf = (url: string) => url.replace(/^\/worklets\//, '').replace(/\.js$/, '');

describe('Worklets: Manifest, Quellordner und Direktlader sind deckungsgleich', () => {
  it('jeder Manifest-Eintrag hat eine Quelldatei', () => {
    for (const w of manifest.worklets) {
      expect(sources, `${w.id} -> ${w.url} hat keine Quelle`).toContain(fileOf(w.url));
    }
  });

  it('jede Quelle wird geladen: über das Manifest oder ihr eigenes Modul', () => {
    const viaManifest = new Set(manifest.worklets.map((w) => fileOf(w.url)));
    for (const name of sources) {
      if (viaManifest.has(name)) continue;
      const loader = DIRECT_LOADED[name];
      expect(loader, `${name} wird weder über das Manifest noch direkt geladen`).toBeTruthy();
      expect(readFileSync(resolve(root, loader), 'utf8')).toContain(`/worklets/${name}.js`);
    }
    expect(viaManifest.size + Object.keys(DIRECT_LOADED).length).toBe(sources.length);
  });

  it('keine Platzhalter-Hashes (der Loader prüft keine Integrität)', () => {
    for (const w of manifest.worklets) expect(w.hash, `${w.id}: hash ohne Prüfung`).toBeUndefined();
  });
});
