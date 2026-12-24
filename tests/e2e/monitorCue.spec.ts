import { test, expect, type Page } from '@playwright/test';
import { entryButton } from './helpers/studioNav';
import { newStudioContext, resetSession } from './helpers/studioAuth';

/**
 * P0-6 (Main-/Monitor-Routing): Wer den Mixer hält, hört Main + DJ-Cue; alle anderen
 * wählen ihren Abhörweg selbst, und die Wahl gilt nur für sie.
 */
async function openStudio(page: Page): Promise<void> {
  await page.goto('/');
  await entryButton(page).click();
  await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 15_000 });
}

test('P0-6: DJ hört Main + Cue, der Monitor-Mix der anderen gilt nur für sie', async ({ browser }) => {
  test.setTimeout(90_000);
  await resetSession();
  const contexts = await Promise.all([0, 1, 2].map(() => newStudioContext(browser)));
  try {
    const [dj, one, two] = await Promise.all(contexts.map((c) => c.newPage()));
    await openStudio(dj);
    await expect(dj.getByLabel('DJ-Monitor')).toBeVisible({ timeout: 15_000 });
    await openStudio(one);
    await openStudio(two);
    const mix = (p: Page) => p.getByLabel('Dein Monitor-Mix');
    await expect(mix(one)).toBeVisible({ timeout: 15_000 });
    const before = await mix(two).inputValue();
    await mix(one).selectOption('PLUGIN_ONLY');
    await expect(mix(one)).toHaveValue('PLUGIN_ONLY');
    await expect(mix(two)).toHaveValue(before);
    await expect(dj.getByLabel('DJ-Monitor')).toBeVisible();
    await mix(one).selectOption('MAIN');
    await expect(mix(one)).toHaveValue('MAIN');
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
