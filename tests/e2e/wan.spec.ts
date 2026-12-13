import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton } from './helpers/studioNav';

/**
 * WAN-Profil-Smoke: vier Browser-Kontexte, jeder mit eigenem gedrosselten
 * Netz (CDP), treten derselben Session bei. Ersetzt `tests/wan-test.runner.ts`,
 * der nie lief (CDP-Sitzung auf `context.pages()[0]` vor der ersten Seite,
 * Mbit/s als Byte/s = 8× zu schnell, feste Produktions-IP, Messwerte nie erhoben,
 * von keiner Suite aufgerufen).
 *
 * Ziel ist `baseURL` (lokaler Dev-Server oder `E2E_BASE_URL`), nie eine feste IP:
 *   npm run test:e2e:wan
 *   E2E_BASE_URL=https://<domain> npm run test:e2e:wan
 *
 * Grenzen (bewusst): Die Drosselung wirkt nur auf den Browser-Netzverkehr
 * (HTTP/WebSocket/Medien), Paketverlust emuliert CDP nicht – dafür braucht es
 * `tc netem` auf dem Rechner. Das ist kein WAN-/PA-Latenznachweis (AGENTS.md
 * Runde 5/8): gemessen wird, ob Session-Spiegelung und Beitritt unter den
 * Profilen funktionieren, und wie lange der Beitritt dauert.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'CDP-Netzdrosselung gibt es nur in Chromium');

interface WanProfile {
  name: string;
  /** Zusätzliche Round-Trip-Latenz in ms. */
  latencyMs: number;
  /** Bandbreite in Mbit/s (je Richtung). */
  mbit: number;
}

/** Vier Profile entsprechend der früheren Bot-Standorte (nbg1/hel1/ash/dj). */
const WAN_PROFILES: readonly WanProfile[] = [
  { name: 'nbg1', latencyMs: 25, mbit: 50 },
  { name: 'hel1', latencyMs: 50, mbit: 20 },
  { name: 'ash', latencyMs: 85, mbit: 10 },
  { name: 'dj-mobil', latencyMs: 45, mbit: 5 },
];

/** CDP erwartet Byte/s: Mbit/s × 10⁶ / 8. */
function mbitToBytesPerSecond(mbit: number): number {
  return Math.round((mbit * 1_000_000) / 8);
}

async function throttle(ctx: BrowserContext, page: Page, profile: WanProfile): Promise<void> {
  // Die CDP-Sitzung braucht eine existierende Seite.
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: profile.latencyMs,
    downloadThroughput: mbitToBytesPerSecond(profile.mbit),
    uploadThroughput: mbitToBytesPerSecond(profile.mbit),
  });
}

test.use({
  permissions: ['microphone'],
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
});

test.beforeEach(async () => {
  await resetSession();
});

test('vier gedrosselte Kontexte treten bei und sehen dieselbe volle Session', async ({ browser }) => {
  test.setTimeout(180_000);
  const contexts: BrowserContext[] = [];
  const pages: Page[] = [];
  try {
    for (const profile of WAN_PROFILES) {
      const ctx = await newStudioContext(browser);
      const page = await ctx.newPage();
      await throttle(ctx, page, profile);
      contexts.push(ctx);
      pages.push(page);

      const t0 = Date.now();
      await page.goto('/');
      await expect(page).toHaveTitle(/audioMONASTRY/, { timeout: 60_000 });
      await entryButton(page).click();
      await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 60_000 });
      test.info().annotations.push({
        type: 'wan-join',
        description: `${profile.name} (${profile.latencyMs} ms, ${profile.mbit} Mbit/s): ${Date.now() - t0} ms bis Studio`,
      });
    }

    // Alle vier sehen die volle Session (Spiegelung über Signalisierung).
    for (const page of pages) {
      await expect(page.getByText(/SESSION (VOLL|4\/4)/)).toBeVisible({ timeout: 30_000 });
    }
  } finally {
    for (const ctx of contexts) await ctx.close();
  }
});
