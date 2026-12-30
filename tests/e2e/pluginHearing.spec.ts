import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, rackRow, switchPluginOn } from './helpers/studioNav';

/**
 * Wer hört was (Betreiber 2026-12-30): Wer ein Plugin hält, hört es immer, auch ohne Mixer. Übernimmt der
 * DJ es, hören es alle, egal wie die acht Titelkanäle, ihre Fader oder der Crossfader stehen.
 * Gemessen wird die gespielte Note (A3 = 220 Hz) am Tonausgang jedes Browsers und am /master-out.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter und Mehrkontext-Session');
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(150_000);

/** Jeden Anschluss an einen Ausgang mithören (ohne ihn zu verändern). */
const listen = () => {
  const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
  const taps: AnalyserNode[] = [];
  (window as unknown as { __taps: AnalyserNode[] }).__taps = taps;
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
    const res = connect.apply(this, args);
    if (args[0] === this.context.destination && !(this.context instanceof OfflineAudioContext)) {
      const tap = this.context.createAnalyser();
      tap.fftSize = 8192; tap.smoothingTimeConstant = 0;
      connect.call(this, tap);
      taps.push(tap);
    }
    return res;
  } as typeof AudioNode.prototype.connect;
};
/** Amplitude der Note am lautesten Ausgang dieser Seite. */
const note = (page: Page): Promise<number> => page.evaluate(() => Math.max(0, ...(window as unknown as { __taps: AnalyserNode[] }).__taps.map((tap) => {
  if (tap.context.state !== 'running') return 0;
  const x = new Float32Array(tap.fftSize);
  tap.getFloatTimeDomainData(x);
  let re = 0, im = 0;
  for (let i = 0; i < x.length; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / x.length), a = (2 * Math.PI * 220 * i) / tap.context.sampleRate;
    re += w * x[i] * Math.cos(a); im -= w * x[i] * Math.sin(a);
  }
  return (4 * Math.hypot(re, im)) / x.length;
})));
async function peak(page: Page, ms = 2000): Promise<number> {
  let best = 0;
  for (const end = Date.now() + ms; Date.now() < end;) { best = Math.max(best, await note(page)); await page.waitForTimeout(100); }
  return best;
}
const HEARD = 3e-3, SILENT = 3e-4;
const hears = (page: Page, why: string) => expect.poll(() => note(page), { timeout: 20_000, intervals: [150], message: why }).toBeGreaterThan(HEARD);
const quiet = async (page: Page, why: string) => {
  await expect.poll(() => note(page), { timeout: 20_000, intervals: [150], message: why }).toBeLessThan(SILENT);
  expect(await peak(page, 1500), why).toBeLessThan(SILENT);
};

async function open(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  await page.addInitScript(listen);
  await page.goto('/');
  await entryButton(page).click();
  return page;
}
async function openDj(ctx: BrowserContext): Promise<Page> {
  const dj = await open(ctx);
  await expect(rackRow(dj, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 30_000 });
  return dj;
}
async function holdNote(page: Page): Promise<void> {
  const key = rackRow(page, 'syntisampler').getByRole('button', { name: 'Note A3', exact: true });
  await key.scrollIntoViewIfNeeded();
  await key.hover();
  await page.mouse.down();
}
/** Alles am Pult zu, was einen Titelkanal leiser macht; ein Plugin darf davon nichts merken. */
async function closeDesk(dj: Page): Promise<void> {
  const zero = async (label: string) => { const f = dj.getByLabel(label, { exact: true }), b = (await f.boundingBox())!; await f.click({ position: label.startsWith('Kanal') ? { x: b.width / 2, y: b.height - 2 } : { x: 2, y: b.height / 2 } }); };
  await zero('Crossfader A–B');
  for (const n of [1, 2, 3, 4]) await zero(`Kanalfader ${n}`);
  await expect(dj.getByLabel('Kanalfader 1', { exact: true })).toHaveAttribute('aria-valuenow', '0');
}
const size = { viewport: { width: 1920, height: 1080 } };

test('Synth-Halter ohne Mixer hört sich immer; mit „Übernehmen“ hören ihn DJ und Gast, egal wie das Pult steht', async ({ browser }) => {
  await resetSession();
  const ctx = [await newStudioContext(browser, size), await newStudioContext(browser, size), await newStudioContext(browser, size)];
  try {
    const dj = await openDj(ctx[0]);
    const [synth, guest] = [await open(ctx[1]), await open(ctx[2])];
    await switchPluginOn(synth, 'syntisampler', 'syntisamplerMONK');
    await dj.getByRole('button', { name: '▶ PLAY' }).first().click();
    const take = dj.getByRole('button', { name: 'syntisamplerMONK übernehmen', exact: true });
    await expect(take).toBeEnabled({ timeout: 20_000 });

    await holdNote(synth);
    await hears(synth, 'der Halter hört sein Plugin ohne den DJ');
    const alone = await peak(synth);
    await quiet(dj, 'nicht übernommen: DJ hört es nicht');
    await quiet(guest, 'nicht übernommen: Gast hört es nicht');

    await closeDesk(dj);
    await take.click();
    await hears(dj, 'übernommen: DJ hört es');
    await hears(guest, 'übernommen: Gast hört es');
    const shared = await peak(synth);
    console.log(`Halter allein ${alone.toFixed(4)}, im Main ${shared.toFixed(4)}, DJ ${(await peak(dj)).toFixed(4)}, Gast ${(await peak(guest)).toFixed(4)}`);
    // Der Halter hört sich einmal: keine zweite, verspätete Kopie aus dem Main des DJ.
    expect(shared).toBeGreaterThan(alone * 0.5);
    expect(shared).toBeLessThan(alone * 1.5);

    await dj.getByRole('button', { name: 'syntisamplerMONK aus dem Main nehmen', exact: true }).click();
    await quiet(dj, 'herausgenommen: DJ hört es nicht mehr');
    await quiet(guest, 'herausgenommen: Gast hört es nicht mehr');
    await hears(synth, 'der Halter hört sich weiter');
    await synth.mouse.up();
    await quiet(synth, 'Taste losgelassen');
  } finally { for (const c of ctx) await c.close().catch(() => undefined); }
});

for (const [name, width] of [['PC', 1920], ['Handy', 390]] as const) {
  test(`Leiste „Plugins“ am ${name}: jeder Regler bleibt in seiner Karte und liegt auf keiner Taste`, async ({ browser }) => {
    await resetSession();
    const ctx = await newStudioContext(browser, { viewport: { width, height: 900 } });
    try {
      const dj = await openDj(ctx);
      const cards = dj.getByLabel('Plugins im Main', { exact: true }).locator('.am-plug');
      await expect(cards).toHaveCount(8);
      const wrong = await cards.evaluateAll((els) => els.flatMap((card) => {
        const c = card.getBoundingClientRect(), f = card.querySelector('[role="slider"]')!.getBoundingClientRect();
        const hits = [...card.querySelectorAll('button')].some((b) => { const r = b.getBoundingClientRect(); return r.left < f.right && f.left < r.right && r.top < f.bottom && f.top < r.bottom; });
        const inside = f.height >= 30 && f.width >= 60 && f.top >= c.top && f.bottom <= c.bottom && f.left >= c.left && f.right <= c.right;
        return inside && !hits ? [] : [`${(card as HTMLElement).dataset.plugin}: ${JSON.stringify({ c, f, hits })}`];
      }));
      expect(wrong).toEqual([]);
    } finally { await ctx.close(); }
  });
}

test('Main-Ausgang: das Plugin klingt erst nach „Übernehmen“, unabhängig von Fadern und Crossfader', async ({ browser }) => {
  await resetSession();
  const ctx = [await newStudioContext(browser, size), await newStudioContext(browser, size), await newStudioContext(browser)];
  try {
    const dj = await openDj(ctx[0]);
    const main = await ctx[2].newPage();
    await main.addInitScript(listen);
    await main.goto('/master-out');
    await main.getByRole('button', { name: 'Main-Ausgabe aktivieren' }).click();
    await expect(main.getByText(/Backend-Main (verbunden|aktiv)/)).toBeVisible({ timeout: 30_000 });
    const synth = await open(ctx[1]);
    await switchPluginOn(synth, 'syntisampler', 'syntisamplerMONK');
    await dj.getByRole('button', { name: '▶ PLAY' }).first().click();
    const take = dj.getByRole('button', { name: 'syntisamplerMONK übernehmen', exact: true });
    await expect(take).toBeEnabled({ timeout: 20_000 });
    await closeDesk(dj);

    await holdNote(synth);
    await hears(synth, 'der Halter hört sich');
    await dj.waitForTimeout(2000);
    await quiet(main, 'nicht übernommen: nichts auf dem Main');
    await take.click();
    await hears(main, 'übernommen: klingt auf dem Main');
    await synth.mouse.up();
    await quiet(main, 'Taste losgelassen: Main still');
  } finally { for (const c of ctx) await c.close().catch(() => undefined); }
});
