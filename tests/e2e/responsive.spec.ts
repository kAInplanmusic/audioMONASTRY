import { DESIGN_WIDTH } from '../../src/core/ui/deviceLayout';
import { test, expect, devices, type Page } from '@playwright/test';
import { entryButton } from './helpers/studioNav';

/**
 * P1-1 Responsive-/Touch-Matrix
 * =============================
 * Prüft, dass Start- und Studio-Ansicht auf den Zielgeräten laden, ohne dass
 * das DOKUMENT horizontal overflowt (interne Scroll-Container wie der Mixer
 * sind erlaubt). Zusätzlich werden Touch-Zielgrößen der Plugin-Toolbar
 * geprüft (≥ 44px, P1-1).
 *
 * Browser-Matrix:
 *   - Chromium: iPhone SE/14, Pixel 7 (Android-Emulation), Desktop 1920
 *   - Firefox:  Desktop 1920
 *   - WebKit:   (Safari/iOS) in CI via `playwright install-deps`; lokal
 *               blockiert, siehe docs/HARDWARE_TEST_MATRIX_2026.md
 */

const TOOLBAR = 'nav[aria-label="Studio-Navigation"]';

/** Playwright-Geräteprofil ohne `defaultBrowserType` (Browser kommt aus dem Project). */
function mobileProfile(name: keyof typeof devices) {
  const { defaultBrowserType: _drop, ...profile } = devices[name];
  return profile;
}

async function startStudio(page: Page) {
  await page.goto('/');
  await entryButton(page).click();
  await expect(page.locator(TOOLBAR)).toBeVisible({ timeout: 30_000 });
  // Handy und Pad zeichnen die Studio-Kopie in fester Breite; der Browser übernimmt die neue
  // Viewport-Angabe erst nach rund 100 ms. Gemessen wird danach.
  await page.waitForFunction((w) => document.documentElement.dataset.device === 'desktop' || Math.abs(document.documentElement.clientWidth - w) <= 4, DESIGN_WIDTH);
}

/** Dokument-Overflow in CSS-Pixeln (scrollWidth - clientWidth). */
async function docOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await docOverflow(page);
  // 1px Toleranz für Rundungsdifferenzen (Subpixel).
  expect(overflow).toBeLessThanOrEqual(1);
}

/** Minimale Touch-Zielhöhe aller Plugin-Toolbar-Buttons. */
async function toolbarMinHeight(page: Page): Promise<number> {
  return page
    .locator(`${TOOLBAR} button`)
    .evaluateAll((btns) => Math.min(...btns.map((b) => b.getBoundingClientRect().height)));
}

async function toggleMixerOnTouch(page: Page) {
  // Nav-Icon per exaktem title selektieren (Playwright getByTitle matcht exakt,
  // die Monitor-Quelle-Buttons haben title="Monitor-Quelle: …" und treffen nicht).
  const mix = page.locator(`${TOOLBAR}`).getByTitle('mixerMONK');
  await mix.scrollIntoViewIfNeeded();
  // Layout-Settling abwarten (lazy DJ-Mixer/Header), damit der Tap sicher trifft.
  await page.waitForTimeout(250);
  await mix.tap();
  await expect(mix).toHaveAttribute('aria-current', 'page');
}

test.describe('Responsive/Touch-Matrix', () => {
  test.describe('iPhone SE (320×568)', () => {
    test.use(mobileProfile('iPhone SE'));
    test.skip(({ browserName }) => browserName === 'firefox', 'iOS/Android-Matrix nur Chromium (WebKit in CI)');

    test('Studio lädt ohne horizontalen Overflow, Touch-Ziele ≥ 44px', async ({ page }) => {
      await startStudio(page);
      await expectNoHorizontalOverflow(page);
      expect(await toolbarMinHeight(page)).toBeGreaterThanOrEqual(44);
    });

    test.describe('Querformat (568×320)', () => {
      test.use({ viewport: { width: 568, height: 320 } });

      test('Studio lädt ohne horizontalen Overflow', async ({ page }) => {
        await startStudio(page);
        await expectNoHorizontalOverflow(page);
      });
    });
  });

  test.describe('iPhone 14 (390×844)', () => {
    test.use(mobileProfile('iPhone 14'));
    test.skip(({ browserName }) => browserName === 'firefox', 'iOS/Android-Matrix nur Chromium (WebKit in CI)');

    test('Studio lädt ohne horizontalen Overflow', async ({ page }) => {
      await startStudio(page);
      await expectNoHorizontalOverflow(page);
    });

    test.describe('Querformat (844×390)', () => {
      test.use({ viewport: { width: 844, height: 390 } });

      test('Studio lädt ohne Overflow und Plugin-Toggle funktioniert', async ({ page }) => {
        await startStudio(page);
        await expectNoHorizontalOverflow(page);
        await toggleMixerOnTouch(page);
      });
    });
  });

  test.describe('Pixel 7 (412×915)', () => {
    test.use(mobileProfile('Pixel 7'));
    test.skip(({ browserName }) => browserName === 'firefox', 'iOS/Android-Matrix nur Chromium (WebKit in CI)');

    test('Studio lädt ohne horizontalen Overflow', async ({ page }) => {
      await startStudio(page);
      await expectNoHorizontalOverflow(page);
    });

    test.describe('Querformat (915×412)', () => {
      test.use({ viewport: { width: 915, height: 412 } });

      test('Studio lädt ohne Overflow und Plugin-Toggle funktioniert', async ({ page }) => {
        await startStudio(page);
        await expectNoHorizontalOverflow(page);
        await toggleMixerOnTouch(page);
      });
    });
  });

  test.describe('iPad (Gen 7) Querformat (1080×810)', () => {
    test.use({ viewport: { width: 1080, height: 810 }, hasTouch: true, isMobile: true });
    test.skip(({ browserName }) => browserName === 'firefox', 'iOS/Android-Matrix nur Chromium (WebKit in CI)');

    test('Studio lädt ohne horizontalen Overflow', async ({ page }) => {
      await startStudio(page);
      await expectNoHorizontalOverflow(page);
    });
  });

  test.describe('iPad 16:9 Breitbild (1180×664)', () => {
    test.use({ viewport: { width: 1180, height: 664 }, hasTouch: true, isMobile: true });
    test.skip(({ browserName }) => browserName === 'firefox', 'iOS/Android-Matrix nur Chromium (WebKit in CI)');

    test('Studio lädt ohne Overflow, Header-Auswahl-Icons sichtbar', async ({ page }) => {
      await startStudio(page);
      await expectNoHorizontalOverflow(page);
      await expect(page.locator('nav[aria-label="Studio-Navigation"]')).toBeVisible();
      // 16 kanonische MONKs (navPlugins = Registry ohne NAV_EXCLUDED), Raster 2×8.
      await expect(page.locator('nav[aria-label="Studio-Navigation"] button')).toHaveCount(16);
    });
  });

  test.describe('iPad Pro 16:9 Breitbild (1366×768)', () => {
    test.use({ viewport: { width: 1366, height: 768 }, hasTouch: true, isMobile: true });
    test.skip(({ browserName }) => browserName === 'firefox', 'iOS/Android-Matrix nur Chromium (WebKit in CI)');

    test('Studio lädt ohne Overflow', async ({ page }) => {
      await startStudio(page);
      await expectNoHorizontalOverflow(page);
    });
  });

  test.describe('Desktop 1920×1080', () => {
    test.use({ viewport: { width: 1920, height: 1080 } });

    test('Studio lädt ohne Overflow und alle Plugin-Icons sind sichtbar', async ({ page }) => {
      await startStudio(page);
      await expectNoHorizontalOverflow(page);
      // 16 kanonische MONKs (Source of Truth: getPluginRegistry() minus NAV_EXCLUDED).
      await expect(page.locator(`${TOOLBAR} button`)).toHaveCount(16);
    });
  });

  test.describe('Schmales Fenster (390 px, ohne Touch)', () => {
    test.use({ viewport: { width: 390, height: 844 } });
    test('kein Knopf im Rack-Kopf verdeckt einen anderen', async ({ page }) => {
      await startStudio(page);
      await expect(page.locator('#rack-record .am-sh')).toBeVisible();
      const covered = await page.evaluate(() => [...document.querySelectorAll('.am-sh')].flatMap((head) => {
        const boxes = [...head.querySelectorAll('button')].map((b) => ({ name: b.getAttribute('aria-label'), r: b.getBoundingClientRect() }));
        return boxes.flatMap((a, i) => boxes.slice(i + 1)
          .filter(({ r }) => a.r.left < r.right - 1 && r.left < a.r.right - 1 && a.r.top < r.bottom - 1 && r.top < a.r.bottom - 1)
          .map((b) => `${a.name} × ${b.name}`));
      }));
      expect(covered).toEqual([]);
    });
  });
});
