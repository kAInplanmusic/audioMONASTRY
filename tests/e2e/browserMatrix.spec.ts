import { test, expect } from '@playwright/test';

/**
 * K2 Browser-Testmatrix: App-Shell lädt und der Fähigkeits-Hinweis entspricht
 * der tatsächlichen Engine. Erwartung wird im selben Browser über dieselben
 * Globals ermittelt und zusätzlich gegen bekannte Engine-Eigenschaften geprüft.
 */
test('Fähigkeits-Hinweis passt zur Engine', async ({ page, browserName }) => {
  const res = await page.goto('/');
  expect(res?.headers()['cross-origin-opener-policy']).toBe('same-origin');
  expect(res?.headers()['cross-origin-embedder-policy']).toMatch(/^(credentialless|require-corp)$/);
  await expect(page).toHaveTitle(/audioMONASTRY/);

  const actual = await page.evaluate(() => {
    const ctx = (window as unknown as { AudioContext?: { prototype: object } }).AudioContext?.prototype ?? {};
    return {
      audioWorklet: typeof AudioWorkletNode === 'function' && 'audioWorklet' in ctx,
      sharedArrayBuffer: typeof SharedArrayBuffer === 'function' && crossOriginIsolated === true,
      webMidi: typeof (navigator as { requestMIDIAccess?: unknown }).requestMIDIAccess === 'function',
      setSinkId: 'setSinkId' in ctx || 'setSinkId' in HTMLMediaElement.prototype,
      offscreenCanvas: typeof OffscreenCanvas === 'function',
    };
  });
  const missing = Object.entries(actual).filter(([, ok]) => !ok).map(([id]) => id);

  // Bekannte Engine-Abweichungen (Stand Playwright 1.62).
  if (browserName === 'chromium') {
    expect(actual.webMidi && actual.setSinkId && actual.audioWorklet).toBe(true);
    // COOP/COEP vom Server: Seite ist isoliert, SharedArrayBuffer verfügbar.
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    expect(actual.sharedArrayBuffer).toBe(true);
  }
  if (browserName === 'webkit') expect(actual.webMidi).toBe(false);

  const notice = page.getByTestId('capability-notice');
  if (missing.length === 0) {
    await expect(notice).toHaveCount(0);
    return;
  }
  await expect(notice).toBeVisible();
  const shown = await notice.locator('li').evaluateAll((els) => els.map((e) => e.getAttribute('data-capability')));
  expect(shown).toEqual(missing);
  if (missing.includes('webMidi')) {
    await expect(notice).toContainText('Kein WebMIDI in diesem Browser – MIDI-Controller nicht nutzbar; Chrome/Edge verwenden');
  }
});
