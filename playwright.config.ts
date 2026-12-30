import { defineConfig, devices } from '@playwright/test';
import { readFileSync } from 'node:fs';

/**
 * audioMONASTRY – E2E-Smoke-Tests (Playwright)
 *
 * Lokal (Standard):
 *   Startet den Dev-Server (Express + Vite) automatisch auf Port 8080.
 *
 * Gegen eine entfernte Instanz (z. B. Hetzner):
 *   E2E_BASE_URL=https://deine-domain.de npm run test:e2e
 *   Dann wird KEIN Dev-Server gestartet und gegen E2E_BASE_URL getestet.
 *
 * Namensraum: bewusst E2E_BASE_URL statt BASE_URL – in Entwickler-Shells ist
 * BASE_URL häufig von AI-Gateways belegt (z. B. CometAPI) und würde die
 * E2E-Läufe still auf den falschen Host lenken.
 *
 * Auth: Der Signalisierungs-Server fährt fail-closed – ohne Token UND ohne
 * expliziten Dev-/Test-Modus blockt er API und Socket außer /api/health. In der CI
 * ließ das ALLE Session-Tests scheitern (Job-Log: „FATAL: STUDIO_ACCESS_TOKEN fehlt
 * und kein expliziter Dev-/Test-Modus aktiv"). Der Reset-Hook /api/session/reset
 * verlangt den Token sogar im Dev-Modus – diese Invariante ist bewusst und wird von
 * tests/server.test.ts abgesichert. Deshalb bekommt die Suite einen Token (CI: env,
 * lokal: .env) und das `studio`-Cookie wird hier zentral für ALLE Kontexte gesetzt.
 */
const E2E_BASE_URL = (process.env.E2E_BASE_URL ?? '').replace(/\/$/, '') || '';
const BASE_URL = E2E_BASE_URL || 'http://localhost:8080';

/** Studio-Token aus der Umgebung oder (lokal) aus der `.env`. */
function studioToken(): string {
  const fromEnv = (process.env.STUDIO_ACCESS_TOKEN ?? '').trim();
  if (fromEnv) return fromEnv;
  try {
    const line = readFileSync(new URL('./.env', import.meta.url), 'utf8')
      .split('\n')
      .find((l) => l.startsWith('STUDIO_ACCESS_TOKEN='));
    return (line?.slice('STUDIO_ACCESS_TOKEN='.length) ?? '').trim().replace(/^["']|["']$/g, '');
  } catch {
    return '';
  }
}

const TOKEN = studioToken();

/**
 * Globales `studio`-Cookie (Portal-Flow; im Betrieb 24 h gültig).
 *
 * Zentral hier statt in einzelnen Specs: würde es nur in einzelnen Specs gesetzt
 * (wie zuvor in collab.spec.ts), wären bei konfiguriertem Token alle übrigen
 * Kontexte ausgesperrt. Ohne Token wird kein Cookie gesetzt.
 */
const storageState = TOKEN
  ? {
      cookies: [
        {
          name: 'studio',
          value: TOKEN,
          domain: new URL(BASE_URL).hostname,
          path: '/',
          expires: -1,
          httpOnly: false,
          secure: new URL(BASE_URL).protocol === 'https:',
          sameSite: 'Lax' as const,
        },
      ],
      origins: [] as { origin: string; localStorage: { name: string; value: string }[] }[],
    }
  : undefined;

/**
 * K2 Browser-Matrix: Chromium ist Standard. Firefox/WebKit sind opt-in
 * (E2E_BROWSERS=all oder z. B. E2E_BROWSERS=chromium,webkit), damit Umgebungen
 * ohne installierte Zusatzbrowser nicht scheitern. Siehe docs/VERIFY_MATRIX.md.
 */
const BROWSERS = (process.env.E2E_BROWSERS ?? 'chromium')
  .split(',').map((b) => b.trim()).filter(Boolean);
const ALL = BROWSERS.includes('all');
const projects = (['chromium', 'firefox', 'webkit'] as const)
  .filter((name) => ALL || BROWSERS.includes(name))
  .map((name) => ({
    name,
    use: {
      ...devices[name === 'chromium' ? 'Desktop Chrome' : name === 'firefox' ? 'Desktop Firefox' : 'Desktop Safari'],
      // Optional vorinstallierter Chromium (abweichende Playwright-Build-Nummer).
      ...(name === 'chromium' && process.env.E2E_CHROMIUM_PATH
        ? { launchOptions: { executablePath: process.env.E2E_CHROMIUM_PATH } }
        : {}),
      // Künstliches Mikrofon mit festem Ton (440 Hz) ohne Rückfrage; WebKit bietet das nicht.
      ...(name === 'firefox'
        ? { launchOptions: { firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'media.navigator.audio.fake_frequency': 440 } } }
        : {}),
    },
    // Zusatzbrowser fahren nur die Matrix-Smoke; die übrige Suite bleibt Chromium.
    ...(name === 'chromium' ? {} : { testMatch: 'browserMatrix.spec.ts' }),
  }));

export default defineConfig({
  projects,
  testDir: './tests/e2e',
  // P2-4 misst CPU gegen die AUSGELIEFERTE App. Der Dev-Server (Vite, React-
  // Dev-Doppel-Renders) meldet reproduzierbar 88,5 % statt 4,7 % (Messbefund
  // 2026-10-18) - deshalb laeuft performance.spec.ts nur noch ueber
  // playwright.performance.config.ts (npm run test:e2e:perf, Prod-Build).
  testIgnore: 'performance.spec.ts',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  // Deep-Test-Lauf (scripts/hetzner/deep-test-run.sh): erweiterte Observability –
  // list + JSON + JUnit, Artefakte (trace/video/screenshot) unter PWOUTPUT.
  // Ohne Deep-Test bleibt alles beim bisherigen Verhalten (nur list).
  ...(process.env.DEEPTEST_RUN
    ? {
        reporter: (process.env.PWREPORTERS && JSON.parse(process.env.PWREPORTERS)) || [['list']],
        outputDir: process.env.PWOUTPUT || 'test-results/e2e',
      }
    : {}),
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    // Deep-Test: Video + Screenshot JEDEM Test mitgeben (Betreiber-Observability).
    ...(process.env.DEEPTEST_RUN ? { video: 'on' as const, screenshot: 'on' as const } : {}),
    ...(storageState ? { storageState } : {}),
  },
  expect: {
    // WebKit rendert beim Kaltstart langsamer (DCT-124 Browser-Matrix).
    timeout: 10_000,
  },
  webServer: E2E_BASE_URL
    ? undefined
    : {
        // `E2E_BUILT=1`: die ausgelieferte App statt der Entwicklungsfassung (Echtzeitmessungen).
        command: process.env.E2E_BUILT === '1' ? 'npm run build && AUDIOMONASTRY_SERVE_DIST=1 node dist/server.cjs' : 'npm run dev',
        url: 'http://localhost:8080/api/health',
        reuseExistingServer: !process.env.CI,
        timeout: 300_000,
      },
});
