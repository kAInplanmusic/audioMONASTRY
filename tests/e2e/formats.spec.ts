import { test, expect, type BrowserContextOptions, type Locator } from '@playwright/test';
import { entryButton } from './helpers/studioNav';
import { newStudioContext, resetSession } from './helpers/studioAuth';

/**
 * Formate (Betreiber 2026-10-06): „Jedes Gerät gleiche Kopie, nur in klein."
 * Handy und Pad zeichnen die Referenzbreite (1440 px) und der Browser
 * verkleinert sie; der PC zeigt dieselbe Oberfläche in seiner Fensterbreite.
 * Handy quer und Pad quer wollen Vollbild. Ignoriert der Browser im Vollbild
 * die Viewport-Angabe (Chromium tut das, gemessen), verlässt die App das
 * Vollbild sofort wieder – die gleiche Kopie geht vor – und zeigt den Hinweis
 * auf die Home-Bildschirm-App (Manifest display: fullscreen).
 *
 * Nur Chromium: Mobil-Emulation (isMobile, Viewport-Angabe) gibt es in
 * Firefox nicht, und WebKit meldet `pointer: coarse` nicht verlässlich.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Mobil-Emulation');

test.beforeEach(async () => {
  await resetSession();
});

const FORMATS: { name: string; layout: string; wantsFullscreen: boolean; options: BrowserContextOptions }[] = [
  { name: 'Handy hochkant', layout: 'phone-portrait', wantsFullscreen: false, options: { viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } },
  { name: 'Handy quer', layout: 'phone-landscape', wantsFullscreen: true, options: { viewport: { width: 852, height: 393 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } },
  { name: 'Pad quer', layout: 'tablet-landscape', wantsFullscreen: true, options: { viewport: { width: 1180, height: 820 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } },
  { name: 'PC/Laptop', layout: 'desktop', wantsFullscreen: false, options: { viewport: { width: 1440, height: 900 } } },
];

test('jedes Gerät zeigt dieselbe Kopie in 1440 px – Handy und Pad nur verkleinert', async ({ browser }) => {
  test.setTimeout(120_000);
  const results: Record<string, { innerWidth: number; mixerWidth: number; navRows: string; scrollWidth: number }> = {};
  for (const f of FORMATS) {
    const ctx = await newStudioContext(browser, f.options);
    try {
      const page = await ctx.newPage();
      await page.goto('/');
      await entryButton(page).click();
      await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 20_000 });
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.layout), { message: f.name }).toBe(f.layout);
      await expect.poll(() => page.evaluate(() => Math.abs(window.innerWidth - 1440) <= 2), { message: `${f.name}: Referenzbreite` }).toBe(true);
      if (f.wantsFullscreen) {
        // Chromium ignoriert im Vollbild die Viewport-Angabe → zurück, Hinweis auf die Home-Bildschirm-App.
        await expect.poll(() => page.evaluate(() => !!document.fullscreenElement), { message: `${f.name}: Vollbild verlassen` }).toBe(false);
        await expect(page.getByTestId('install-hint')).toBeVisible();
      } else {
        await expect(page.getByTestId('install-hint')).toHaveCount(0);
      }
      // Volle Oberfläche überall: das Pult ist beim Halter offen, keine Sonderansicht.
      await expect(page.getByRole('slider', { name: 'Main-Out LEVEL' })).toBeVisible({ timeout: 15_000 });
      results[f.name] = await page.evaluate(() => ({
        innerWidth: window.innerWidth,
        mixerWidth: Math.round(document.getElementById('rack-mixer')?.getBoundingClientRect().width ?? 0),
        navRows: getComputedStyle(document.querySelector('nav[aria-label="Studio-Navigation"]') as Element).gridTemplateColumns,
        scrollWidth: document.documentElement.scrollWidth,
      }));
    } finally {
      await ctx.close();
    }
  }
  const pc = results['PC/Laptop'];
  for (const f of FORMATS) {
    const r = results[f.name];
    expect(r.scrollWidth, `${f.name}: kein waagerechter Überlauf`).toBeLessThanOrEqual(r.innerWidth);
    expect(Math.abs(r.mixerWidth - pc.mixerWidth), `${f.name}: Mixer gleich breit wie am PC`).toBeLessThanOrEqual(2);
    expect(r.navRows, `${f.name}: Kopf gleich aufgebaut wie am PC`).toBe(pc.navRows);
  }
});

test.describe('Drehen', () => {
  test.use({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });

  test('Handy hochkant → quer: Format wechselt live, die Kopie bleibt dieselbe', async ({ page }) => {
    await page.goto('/');
    await entryButton(page).click();
    await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.layout)).toBe('phone-portrait');
    await page.setViewportSize({ width: 852, height: 393 });
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.layout)).toBe('phone-landscape');
    await expect.poll(() => page.evaluate(() => Math.abs(window.innerWidth - 1440) <= 2)).toBe(true);
    await expect(page.getByRole('slider', { name: 'Main-Out LEVEL' })).toBeVisible();
  });
});

test.describe('Großansicht', () => {
  test.use({ viewport: { width: 852, height: 393 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });

  test('Handy quer: eigenes Plugin füllt den Bildschirm, wechselt zur DJ-Ansicht und zurück ins Studio', async ({ page }) => {
    await page.goto('/');
    await entryButton(page).click();
    await expect(page.locator('#rack-mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 20_000 });
    const rack = page.locator('#rack-drumsampler');
    await rack.getByRole('button', { name: 'drumsamplerMONK An', exact: true }).click();
    await expect(rack).toHaveAttribute('data-plugin-owner', 'me');
    // Zugeklappt: die Großansicht klappt das Plugin auf, sonst wäre sie leer.
    await rack.getByRole('button', { name: 'drumsamplerMONK zuklappen' }).click();
    await rack.getByRole('button', { name: 'drumsamplerMONK groß öffnen' }).tap();
    const big = page.getByRole('dialog', { name: 'drumsamplerMONK groß' });
    const step = big.getByRole('button', { name: 'Step 5', exact: true });
    await expect(step).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(852);
    const sizes = await big.locator('button, select').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { n: e.getAttribute('aria-label') ?? e.textContent, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; }));
    expect(sizes.filter((s) => s.w < 44 || s.h < 44), 'alles fingergroß').toEqual([]);
    expect(sizes.filter((s) => s.right > 852 || s.bottom > 393), 'alles im Bild').toEqual([]);
    await step.tap();
    await expect(step).toHaveAttribute('aria-pressed', 'true');
    await big.getByRole('button', { name: 'DJ', exact: true }).tap();
    await expect(page.getByRole('dialog', { name: 'DJ-Ansicht' })).toBeVisible();
    await page.getByRole('button', { name: 'drumsampler', exact: true }).tap();
    await expect(step).toHaveAttribute('aria-pressed', 'true');
    await big.getByRole('button', { name: '‹ Studio' }).tap();
    await expect(big).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => Math.abs(window.innerWidth - 1440) <= 2)).toBe(true);
    // Derselbe Stand steht im Studio.
    await expect(rack.locator('button[aria-label="Step 5"]')).toHaveAttribute('aria-pressed', 'true');
  });

  test('Handy quer: recordMONK nimmt groß auf, der Take steht danach im Studio', async ({ page }) => {
    await page.goto('/');
    await entryButton(page).click();
    await expect(page.locator('#rack-mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 20_000 });
    const rack = page.locator('#rack-record');
    await rack.getByRole('button', { name: 'recordMONK An', exact: true }).click();
    await expect(rack).toHaveAttribute('data-plugin-owner', 'me');
    await rack.getByRole('button', { name: 'recordMONK groß öffnen' }).tap();
    const big = page.getByRole('dialog', { name: 'recordMONK groß' });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(852);
    const start = big.getByRole('button', { name: 'Aufnahme starten' });
    await start.tap();
    await big.getByRole('button', { name: 'Aufnahme stoppen' }).tap();
    await expect(start).toBeVisible();
    await expect(big.getByRole('button', { name: 'Take 1 anhören' })).toBeEnabled({ timeout: 15_000 });
    const sizes = await big.locator('button, select').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { n: e.getAttribute('aria-label') ?? e.textContent, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; }));
    expect(sizes.filter((s) => s.w < 44 || s.h < 44), 'alles fingergroß').toEqual([]);
    expect(sizes.filter((s) => s.right > 852 || s.bottom > 393), 'alles im Bild').toEqual([]);
    await big.getByRole('button', { name: '‹ Studio' }).tap();
    await expect(rack.locator('button[aria-label^="Take anhören: "]')).toHaveCount(1);
  });

  test('Handy quer: die übrigen Großansichten passen ins Bild und ändern den Stand des Studios', async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto('/');
    await entryButton(page).click();
    await expect(page.locator('#rack-mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 20_000 });
    // Taste in der Großansicht und was danach im Studio stehen muss.
    const cases: [string, string, (rack: Locator) => Promise<void>][] = [
      ['drop', 'Loop', (rack) => expect(rack.getByRole('button', { name: 'Schleife' })).toHaveClass(/am-on/)],
      ['effect', 'Wash', (rack) => expect(rack.getByRole('button', { name: 'Effekt-Charakter Wash' })).toHaveAttribute('aria-pressed', 'true')],
      ['syntisampler', 'Step 5', (rack) => expect(rack.getByRole('button', { name: 'Step 5', exact: true })).toHaveAttribute('aria-pressed', 'true')],
      ['instru', 'Pads', (rack) => expect(rack.getByRole('tab', { name: 'PADS' })).toHaveAttribute('aria-selected', 'true')],
      ['stem', 'Warp', (rack) => expect(rack.getByRole('button', { name: /^WARP/ })).toHaveAttribute('aria-pressed', 'false')],
      ['spatial', 'Im Raum', (rack) => expect(rack.getByRole('button', { name: 'Drops im Raum aktiv' })).toHaveText('ON')],
    ];
    for (const [id, key, check] of cases) {
      const rack = page.locator(`#rack-${id}`), name = `${id}MONK`;
      await rack.getByRole('button', { name: `${name} An`, exact: true }).click();
      await expect(rack).toHaveAttribute('data-plugin-owner', 'me');
      await rack.getByRole('button', { name: `${name} groß öffnen` }).tap();
      const big = page.getByRole('dialog', { name: `${name} groß` });
      await expect(big.getByRole('button', { name: key, exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(852);
      const wrong = await big.locator('button, select').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { n: e.getAttribute('aria-label') ?? e.textContent, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; })
        .filter((s) => s.w < 44 || s.h < 44 || s.right > 852 || s.bottom > 393));
      expect(wrong, `${name}: fingergroß und im Bild`).toEqual([]);
      await big.getByRole('button', { name: key, exact: true }).tap();
      await big.getByRole('button', { name: '‹ Studio' }).tap();
      await expect(big).toHaveCount(0);
      await check(rack);
    }
  });
});
