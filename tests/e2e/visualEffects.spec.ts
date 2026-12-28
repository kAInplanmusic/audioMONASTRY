import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { resetSession } from './helpers/studioAuth';
import { entryButton } from './helpers/studioNav';

/**
 * V8: Ohne Pod zeichnet der Browser. Die Clips laufen dann durch dieselbe Effektkette wie auf dem Pod,
 * ohne Bedienung; ohne WebGL/WebGPU bleibt der Referenzpfad sichtbar statt einer schwarzen Fläche.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: WebGL-Effektkette');

test.beforeEach(async () => { await resetSession(); });

test('Browser-Rückfall: Clip läuft durch die Effektkette', async ({ page }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  // Ausgenommen: Nachlade-Socket des Vite-Dev-Servers, wenn ein zweiter Dev-Server dessen Port belegt.
  page.on('pageerror', (e) => { if (e.message !== 'WebSocket closed without opened.') errors.push(e.message); });
  const clip = readFileSync(new URL('./fixtures/clip.webm', import.meta.url));
  await page.route('**/api/ai/vision/bank/**', (route) => route.fulfill({ status: 200, contentType: 'video/webm', body: clip }));
  await page.goto('/');
  await entryButton(page).click();
  await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 20_000 });
  const toggle = page.getByLabel('Visual-Liveshow öffnen');
  await expect(toggle).toBeEnabled({ timeout: 30_000 });
  if ((await toggle.getAttribute('aria-pressed')) === 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();

  const canvas = page.getByTestId('visual-canvas');
  await expect(canvas).toHaveAttribute('data-effects', /\S/, { timeout: 30_000 });
  const colours = () => canvas.evaluate((c) => {
    const el = c as HTMLCanvasElement;
    const d = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data;
    const seen = new Set<number>();
    for (let i = 0; i < d.length; i += 4 * 997) seen.add(((d[i] >> 5) << 6) | ((d[i + 1] >> 5) << 3) | (d[i + 2] >> 5));
    return seen.size;
  });
  await expect.poll(colours, { timeout: 20_000 }).toBeGreaterThan(8);

  // Umschalter: der dritte Pfad (WebGPU) fehlt hier; es muss auf den Referenzpfad zurückgehen und weiterzeichnen.
  const mode = page.locator('[data-renderer-mode]');
  await mode.click();
  await expect(mode).toHaveAttribute('data-renderer-mode', 'gl');
  await mode.click();
  if (!(await page.evaluate(async () => Boolean(await (navigator as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter())))) {
    await expect(mode).toHaveAttribute('data-renderer-mode', 'canvas2d', { timeout: 10_000 });
    await expect.poll(colours, { timeout: 20_000 }).toBeGreaterThan(8);
  }
  expect(errors).toEqual([]);
  await toggle.evaluate((el) => (el as HTMLElement).click());
});
