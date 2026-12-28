import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, rackRow, switchPluginOff, switchPluginOn } from './helpers/studioNav';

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

/** Beitritt über den Eingangsknopf; liefert die Dauer bis zum sichtbaren Studio in ms. */
async function enterStudio(page: Page, timeout = 60_000): Promise<number> {
  const t0 = Date.now();
  await page.goto('/', { timeout });
  await expect(page).toHaveTitle(/audioMONASTRY/, { timeout });
  await entryButton(page).click();
  await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout });
  return Date.now() - t0;
}

const eqGain = (page: Page) => rackRow(page, 'eq').getByRole('slider', { name: 'EQ-Gain' }).first();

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

      const joinMs = await enterStudio(page);
      test.info().annotations.push({
        type: 'wan-join',
        description: `${profile.name} (${profile.latencyMs} ms, ${profile.mbit} Mbit/s): ${joinMs} ms bis Studio`,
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

/**
 * Schmale Leitung: die App ist schon geladen (der Dev-Server liefert ungebündelte Module, ihr Ladevolumen sagt
 * nichts über den Betrieb), ab dann läuft alles über 1 Mbit/s: Beitritt, Übernahme, Spiegelung in beide Richtungen.
 */
test('1 Mbit/s: Beitritt, Übernahme und Spiegelung funktionieren in beide Richtungen', async ({ browser }) => {
  test.setTimeout(180_000);
  const fast = await newStudioContext(browser);
  const slow = await newStudioContext(browser);
  try {
    const fastPage = await fast.newPage();
    const slowPage = await slow.newPage();
    await enterStudio(fastPage);
    await slowPage.goto('/');
    await expect(entryButton(slowPage)).toBeVisible({ timeout: 60_000 });
    await throttle(slow, slowPage, { name: 'schmal', latencyMs: 100, mbit: 1 });
    const t0 = Date.now();
    await entryButton(slowPage).click();
    await expect(slowPage.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 60_000 });
    await expect(slowPage.getByText(/SESSION 2\/4/)).toBeVisible({ timeout: 60_000 });
    test.info().annotations.push({ type: 'wan-join', description: `schmal (100 ms, 1 Mbit/s): ${Date.now() - t0} ms vom Klick bis 2/4` });

    // Der schmale Teilnehmer stellt ein, der schnelle übernimmt genau diesen Stand.
    await switchPluginOn(slowPage, 'eq', 'eqMONK');
    await eqGain(slowPage).focus();
    for (let i = 0; i < 4; i += 1) await eqGain(slowPage).press('ArrowUp');
    await expect(rackRow(fastPage, 'eq')).toHaveAttribute('data-plugin-owner', 'other', { timeout: 15_000 });
    await switchPluginOff(slowPage, 'eq', 'eqMONK');
    await expect(rackRow(fastPage, 'eq')).toHaveAttribute('data-plugin-owner', 'none', { timeout: 15_000 });
    await switchPluginOn(fastPage, 'eq', 'eqMONK');
    await expect(eqGain(fastPage)).toHaveAttribute('aria-valuenow', '2', { timeout: 15_000 });
    // Und zurück: die Übernahme des schnellen erreicht den schmalen.
    await expect(rackRow(slowPage, 'eq')).toHaveAttribute('data-plugin-owner', 'other', { timeout: 15_000 });
  } finally {
    await fast.close();
    await slow.close();
  }
});

/**
 * Aussetzer: der DJ (Mixer-Halter) ist kurz offline. Er behält den Mixer (Karenz am Server), und was die anderen
 * in der Zwischenzeit geändert haben, gilt nach der Rückkehr auch bei ihm.
 */
test('offline und zurück: Mixer bleibt beim DJ, verpasste Änderungen kommen nach', async ({ browser }) => {
  test.setTimeout(180_000);
  const dj = await newStudioContext(browser);
  const other = await newStudioContext(browser);
  try {
    const djPage = await dj.newPage();
    const otherPage = await other.newPage();
    await enterStudio(djPage);
    await expect(rackRow(djPage, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 20_000 });
    await enterStudio(otherPage);
    await expect(djPage.getByText(/SESSION 2\/4/)).toBeVisible({ timeout: 20_000 });

    const cdp = await dj.newCDPSession(djPage);
    await cdp.send('Network.enable');
    const net = (offline: boolean) => cdp.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await net(true);
    const t0 = Date.now();
    await expect(otherPage.getByText(/SESSION 1\/4/)).toBeVisible({ timeout: 60_000 });
    test.info().annotations.push({ type: 'wan-offline', description: `Ausfall bei den anderen sichtbar nach ${Date.now() - t0} ms` });

    // Während der DJ fehlt: der Mixer bleibt seiner, der andere stellt eqMONK ein und gibt ihn frei.
    await expect(rackRow(otherPage, 'mixer')).toHaveAttribute('data-plugin-owner', 'other');
    await switchPluginOn(otherPage, 'eq', 'eqMONK');
    await eqGain(otherPage).focus();
    for (let i = 0; i < 4; i += 1) await eqGain(otherPage).press('ArrowUp');
    await expect(eqGain(otherPage)).toHaveAttribute('aria-valuenow', '2');
    await switchPluginOff(otherPage, 'eq', 'eqMONK');

    await net(false);
    const t1 = Date.now();
    await expect(otherPage.getByText(/SESSION 2\/4/)).toBeVisible({ timeout: 60_000 });
    test.info().annotations.push({ type: 'wan-offline', description: `wieder verbunden nach ${Date.now() - t1} ms` });
    await expect(rackRow(djPage, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 15_000 });
    await expect(rackRow(otherPage, 'mixer')).toHaveAttribute('data-plugin-owner', 'other');
    await switchPluginOn(djPage, 'eq', 'eqMONK');
    await expect(eqGain(djPage)).toHaveAttribute('aria-valuenow', '2', { timeout: 15_000 });
  } finally {
    await dj.close();
    await other.close();
  }
});
