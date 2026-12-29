import { test, expect } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, openStudioMenu, rackRow, switchPluginOn, switchPluginOff } from './helpers/studioNav';

test.beforeEach(async () => { await resetSession(); });
test('operator modes replicate with ownership; aiMONK stays open for both users', async ({ browser }) => {
  const a = await newStudioContext(browser), b = await newStudioContext(browser);
  try {
    const one = await a.newPage(), two = await b.newPage();
    for (const page of [one, two]) {
      await page.goto('/'); await entryButton(page).click();
      await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 30000 });
      const dock = page.locator('#ai-monk-dock');
      await expect(dock).toBeVisible();
      await expect(dock.locator('select')).toHaveCount(0);
      await expect(dock.getByRole('button', { name: /Modus|PRO|zuklappen|aufklappen/ })).toHaveCount(0);
      await expect(page.locator('#rack-ai')).toHaveCount(0);
    }
    await switchPluginOn(one, 'effect', 'effectMONK');
    await expect(rackRow(two, 'effect')).toHaveAttribute('data-plugin-mode', 'ON');
    await expect(rackRow(two, 'effect')).toHaveAttribute('data-plugin-owner', 'other');
    for (const label of ['Aus', 'An', 'KI-gesteuert']) {
      await expect(two.getByRole('button', { name: `effectMONK ${label}`, exact: true })).toBeDisabled();
    }
    await one.getByRole('button', { name: 'effectMONK KI-gesteuert', exact: true }).click();
    await expect(rackRow(one, 'effect')).toHaveAttribute('data-plugin-mode', 'AI');
    await expect(rackRow(two, 'effect')).toHaveAttribute('data-plugin-mode', 'AI');
    await expect(rackRow(one, 'effect').locator('[data-testid="effect-rack"]')).toHaveCount(1);
    await expect(rackRow(one, 'effect').locator('[data-testid="effect-rack"]')).toBeHidden();
    await expect(rackRow(two, 'effect').locator('[data-testid="effect-rack"]')).toHaveCount(0);
    for (const page of [one, two]) {
      await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-owner', 'none');
      await expect(page.getByRole('button', { name: 'effectMONK An', exact: true })).toBeEnabled();
    }
    await switchPluginOff(one, 'effect', 'effectMONK');
    await expect(rackRow(two, 'effect')).toHaveAttribute('data-plugin-mode', 'OFF');
    await expect(rackRow(two, 'effect')).toHaveAttribute('data-plugin-owner', 'none');
    await expect(rackRow(one, 'effect').locator('[data-testid="effect-rack"]')).toHaveCount(0);
    await switchPluginOn(two, 'effect', 'effectMONK');
    await expect(rackRow(one, 'effect')).toHaveAttribute('data-plugin-owner', 'other');
    await one.screenshot({ path: 'test-results/operator-modes.png', fullPage: true });
    await switchPluginOff(two, 'effect', 'effectMONK');
    await switchPluginOn(one, 'effect', 'effectMONK');
    await one.getByRole('button', { name: 'effectMONK KI-gesteuert', exact: true }).click();
    await expect(rackRow(two, 'effect')).toHaveAttribute('data-plugin-owner', 'none');
    await switchPluginOn(two, 'effect', 'effectMONK');
    await expect(rackRow(one, 'effect')).toHaveAttribute('data-plugin-mode', 'ON');
    await expect(rackRow(one, 'effect').locator('[data-testid="effect-rack"]')).toHaveCount(0);
    // Den Diagnose-Hook gibt es nur im Entwicklungs-Build.
    await two.waitForFunction(() => { const m = (window as any).__webRTCManager; return !m || m.getPluginDelegation('effect') === null; });
    await switchPluginOff(two, 'effect', 'effectMONK');
    for (const page of [one, two]) await expect(page.locator('#ai-monk-dock')).toBeVisible();
  } finally { await a.close(); await b.close(); }
});

test('rapid An then KI selection waits for one authority claim and applies only the final intent', async ({ page }) => {
  await page.goto('/'); await entryButton(page).click();
  await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 30000 });
  await page.evaluate(() => {
    for (const name of ['effectMONK An', 'effectMONK KI-gesteuert']) {
      (document.querySelector(`button[aria-label="${name}"]`) as HTMLButtonElement).click();
    }
  });
  await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-mode', 'AI');
  await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-owner', 'none');
  await switchPluginOff(page, 'effect', 'effectMONK');
});

test('KI und Visuals schaltet nur der Mixer-Halter; eqMONK und dspMONK haben keine KI', async ({ browser }) => {
  const a = await newStudioContext(browser), b = await newStudioContext(browser);
  try {
    const dj = await a.newPage(), guest = await b.newPage();
    for (const page of [dj, guest]) {
      await page.goto('/'); await entryButton(page).click();
      await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 30000 });
      await expect(page.locator('#ai-monk-request')).toBeEnabled();
      for (const name of ['eqMONK', 'dspMONK']) {
        await expect(page.getByRole('button', { name: `${name} An`, exact: true })).toHaveCount(1);
        await expect(page.getByRole('button', { name: `${name} KI-gesteuert`, exact: true })).toHaveCount(0);
      }
      await openStudioMenu(page);
    }
    const label = { name: 'KI der Session an oder aus', exact: true };
    const mine = dj.getByRole('button', label), other = guest.getByRole('button', label);
    await expect(mine).toBeEnabled();
    await expect(other).toBeDisabled();
    const visuals = { name: 'Visual-Liveshow öffnen', exact: true };
    await expect(guest.getByRole('button', visuals)).toBeDisabled();
    const before = await mine.getAttribute('aria-pressed');
    const after = before === 'true' ? 'false' : 'true';
    await mine.click();
    for (const button of [mine, other]) await expect(button).toHaveAttribute('aria-pressed', after);
    await mine.click();
    for (const button of [mine, other]) await expect(button).toHaveAttribute('aria-pressed', before!);
  } finally { await a.close(); await b.close(); }
});
