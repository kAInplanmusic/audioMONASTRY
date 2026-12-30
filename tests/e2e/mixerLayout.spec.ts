import { test, expect } from '@playwright/test';
import { entryButton } from './helpers/studioNav';
import { resetSession } from './helpers/studioAuth';

/** Bank-Umschalter, Makros und Crossfader-Kurve lagen bei 1280 px unter dem rechten Deck. */
test('mixerMONK: kein Bedienelement liegt unter einem Deck, von 1024 bis 1920 px', async ({ page }) => {
  await resetSession();
  await page.goto('/');
  await entryButton(page).click();
  const rack = page.locator('#rack-mixer');
  await expect(rack.getByTestId('deck-R')).toBeVisible({ timeout: 25_000 });
  for (const width of [1024, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const bank = rack.getByRole('group', { name: 'Bank wählen' });
    for (const name of [/^B/, /^A/]) {
      await bank.getByRole('button', { name }).click({ timeout: 5000 }); // Playwright verweigert verdeckte Ziele
      await expect(bank.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    }
    const covered = await rack.locator('.am-center').evaluate((center) => {
      const decks = [...document.querySelectorAll('#rack-mixer [data-testid^="deck-"].am-ctl')].map((d) => d.getBoundingClientRect());
      return [...center.querySelectorAll('button, select, [role=slider]')].filter((el) => {
        const r = el.getBoundingClientRect();
        return decks.some((d) => r.right > d.left + 1 && r.left < d.right - 1 && r.bottom > d.top + 1 && r.top < d.bottom - 1);
      }).map((el) => el.getAttribute('aria-label') ?? el.textContent);
    });
    expect(covered, `${width} px`).toEqual([]);
    expect(await rack.locator('.am-ctl').count()).toBe(2);
  }
});
