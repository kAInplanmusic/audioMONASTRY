import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, rackRow, switchPluginOn } from './helpers/studioNav';

/**
 * dropMONK mit zwei Nutzern (Betreiber 2026-12-29): Vorschläge entstehen von selbst, der DJ hört vor
 * und entscheidet. Gemessen wird am Main-Ausgang (/master-out): Titel A trägt den Ton 440 Hz, Titel B
 * 5000 Hz. Titel B liegt nur bereit – sein Ton kommt allein durch einen angenommenen Drop auf Main.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter und Mehrkontext-Session');
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(300_000);

const A = { name: 'Testtitel A', url: '/api/media/r2/a.wav', bpm: 120, tone: 440 };
const B = { name: 'Testtitel B', url: '/api/media/r2/b.wav', bpm: 120, tone: 5000 };
type Title = typeof A;

/** 180 s Mono-WAV: Kick auf jedem Beat und ein Dauerton. */
function wav(t: Pick<Title, 'bpm' | 'tone'>, seconds = 180): Buffer {
  const sr = 24_000, n = sr * seconds, out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24); out.writeUInt32LE(sr * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = i / sr, beat = s % (60 / t.bpm);
    out.writeInt16LE(Math.round(32767 * (0.12 * Math.sin(2 * Math.PI * t.tone * s) + 0.4 * Math.exp(-beat * 40) * Math.sin(2 * Math.PI * 55 * beat))), 44 + i * 2);
  }
  return out;
}
const AUDIO: Record<string, Buffer> = { 'a.wav': wav(A), 'b.wav': wav(B) };

/** Jeden Anschluss an einen Ausgang mithören (ohne ihn zu verändern). */
const listen = () => {
  const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
  const taps: AnalyserNode[] = [];
  (window as unknown as { __taps: AnalyserNode[] }).__taps = taps;
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
    const res = connect.apply(this, args);
    if (args[0] === this.context.destination && !(this.context instanceof OfflineAudioContext)) {
      const tap = this.context.createAnalyser();
      tap.fftSize = 16384; tap.smoothingTimeConstant = 0; tap.minDecibels = -180;
      connect.call(this, tap);
      taps.push(tap);
    }
    return res;
  } as typeof AudioNode.prototype.connect;
};
/** Lautester Pegel (dB) um einen Ton an den Ausgängen dieser Seite (± 2 Halbtöne: ein Drop passt die Tonart an). */
const level = (page: Page, hz: number): Promise<number> => page.evaluate((tone) => {
  let best = -200;
  for (const tap of (window as unknown as { __taps: AnalyserNode[] }).__taps) {
    if (tap.context.state !== 'running') continue;
    const f = new Float32Array(tap.frequencyBinCount);
    tap.getFloatFrequencyData(f);
    const width = tap.context.sampleRate / tap.fftSize;
    for (let i = Math.floor((tone * 0.87) / width); i <= Math.ceil((tone * 1.13) / width); i++) best = Math.max(best, f[i]);
  }
  return best;
}, hz);
/** Lautester Pegel über eine Zeit. */
async function loudest(page: Page, hz: number, ms: number): Promise<number> {
  let best = -200;
  for (const end = Date.now() + ms; Date.now() < end;) { best = Math.max(best, await level(page, hz)); await page.waitForTimeout(150); }
  return best;
}

async function openStudio(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  await page.addInitScript(listen);
  await page.route('**/api/media/r2/**', (r) => {
    const body = AUDIO[new URL(r.request().url()).pathname.split('/').pop() ?? ''];
    return r.fulfill(body ? { status: 200, contentType: 'audio/wav', headers: { 'cross-origin-resource-policy': 'same-origin' }, body } : { status: 404 });
  });
  const rows = [A, B].map((t) => ({ id: t.url, key: t.url, name: t.name, title: t.name, artist: 'Test', url: t.url, bpm: t.bpm, category: 'Techno', genre: 'Techno' }));
  await page.route('**/api/library*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, music: rows, musicTracks: rows, tracks: rows, samples: [], items: rows }) }));
  await page.goto('/');
  await entryButton(page).click();
  await expect(rackRow(page, 'mixer')).toBeVisible({ timeout: 60_000 });
  return page;
}

async function load(page: Page, side: 'L' | 'R', channel: number, t: Title): Promise<void> {
  const deck = page.getByTestId(`deck-${side}`);
  if (side === 'R') await deck.getByRole('button', { name: 'CDJ', exact: true }).click();
  const pick = deck.getByLabel(`Track laden auf Kanal ${channel}`, { exact: true });
  await pick.focus();
  await pick.selectOption(t.url);
  await expect(deck.getByTitle('Beat Jump +16')).toBeEnabled({ timeout: 30_000 });
}

test.beforeEach(async () => { await resetSession(); });

test('Vorschlag → DJ hört privat vor, lehnt ab oder nimmt an; nur Angenommenes kommt auf Main', async ({ browser }) => {
  const size = { viewport: { width: 1920, height: 1080 } };
  const ctx = [await newStudioContext(browser, size), await newStudioContext(browser, size), await newStudioContext(browser)];
  try {
    const dj = await openStudio(ctx[0]);
    await expect(rackRow(dj, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 30_000 });
    const main = await ctx[2].newPage();
    await main.addInitScript(listen);
    await main.goto('/master-out');
    await main.getByRole('button', { name: 'Main-Ausgabe aktivieren' }).click();
    await expect(main.getByText(/Backend-Main (verbunden|aktiv)/)).toBeVisible({ timeout: 30_000 });
    const dropper = await openStudio(ctx[1]);
    await switchPluginOn(dropper, 'drop', 'dropMONK');

    await load(dj, 'L', 1, A);
    await load(dj, 'R', 2, B);
    await dj.getByTestId('deck-L').getByTitle('PLAY/PAUSE (Deck)').click();
    await expect.poll(() => level(main, A.tone), { timeout: 40_000, message: 'Titel A läuft auf Main' }).toBeGreaterThan(-60);
    expect(await level(main, B.tone), 'Titel B liegt nur bereit').toBeLessThan(-90);

    // Von selbst: mehrere verschiedene Vorschläge, beim Halter und beim DJ.
    const mine = dropper.getByTestId('drop-proposals').locator('li[data-status="open"]');
    await expect.poll(() => mine.count(), { timeout: 60_000 }).toBeGreaterThanOrEqual(3);
    const list = dj.getByTestId('for-dj'), open = list.locator('li[data-status="open"]');
    await expect.poll(() => open.count()).toBeGreaterThanOrEqual(3);
    const overlay = open.filter({ hasText: B.name });
    await expect(overlay.first()).toBeVisible();

    // Wer nicht auflegt, kann nichts freigeben – auch nicht am Knopf vorbei.
    await expect(dropper.getByRole('button', { name: 'Annehmen' })).toHaveCount(0);
    const forced = await dropper.evaluate(async () => {
      const { webRTCManager } = await import('/src/utils/WebRTCManager.ts' as string) as { webRTCManager: { getHandoff(): { entries: { id: string }[] }; requestHandoff(a: string, p: object): Promise<{ ok: boolean; reason?: string }> } };
      return webRTCManager.requestHandoff('decide', { id: webRTCManager.getHandoff().entries[0].id, accept: true });
    });
    expect(forced).toMatchObject({ ok: false, reason: 'not-dj' });

    // Vorhören: Ton nur am Gerät des DJ.
    await overlay.first().getByRole('button', { name: '▶ Vorhören' }).click();
    const before = await level(dj, B.tone);
    let atDj = -200, atMain = -200;
    for (const end = Date.now() + 30_000; Date.now() < end && atDj < -60;) {
      atDj = Math.max(atDj, await level(dj, B.tone)); atMain = Math.max(atMain, await level(main, B.tone));
      await dj.waitForTimeout(150);
    }
    atMain = Math.max(atMain, await loudest(main, B.tone, 4000));
    console.log(`Vorhören ${B.tone} Hz: DJ vorher ${before.toFixed(1)}, dabei ${atDj.toFixed(1)} dB, Main ${atMain.toFixed(1)} dB; ${await list.innerText()}`);
    expect(atDj).toBeGreaterThan(-60);
    expect(atMain).toBeLessThan(-90);

    // Ablehnen: nichts davon auf Main.
    const n = await overlay.count();
    await overlay.first().getByRole('button', { name: /ablehnen$/ }).click();
    await expect.poll(() => overlay.count()).toBe(n - 1);
    const rejected = await loudest(main, B.tone, 20_000);
    console.log(`Nach Ablehnen auf Main: ${rejected.toFixed(1)} dB`);
    expect(rejected).toBeLessThan(-90);

    // Annehmen: Titel B fällt auf Titel A, auf Main zu hören, danach ist wieder nur A da.
    if (!await overlay.count()) {
      await dropper.getByRole('button', { name: 'Neue Vorschläge' }).click();
      await expect.poll(() => overlay.count(), { timeout: 30_000 }).toBeGreaterThan(0);
    }
    await overlay.first().getByRole('button', { name: 'Annehmen' }).click();
    await expect.poll(() => level(main, B.tone), { timeout: 45_000, intervals: [150], message: 'angenommener Drop klingt auf Main' }).toBeGreaterThan(-70);
    console.log(`Nach Annehmen auf Main: ${(await loudest(main, B.tone, 1500)).toFixed(1)} dB`);
    await expect.poll(() => level(main, B.tone), { timeout: 60_000 }).toBeLessThan(-90);
    expect(await level(main, A.tone), 'Titel A läuft weiter').toBeGreaterThan(-60);
  } catch (e) {
    for (const c of ctx) for (const p of c.pages()) console.log(p.url(), (await p.locator('body').innerText().catch(() => '')).slice(0, 600));
    throw e;
  } finally { for (const c of ctx) await c.close().catch(() => undefined); }
});

/** Erzeugtes Audio: ▶ hört nur der Halter, der Eintrag liegt beim DJ und kommt über dessen Kanal auf Main. */
for (const made of [
  { id: 'voice', name: 'voiceMONK', api: '**/api/voice/tts', button: 'Sprechen' },
  { id: 'song', name: 'songMONK', api: '**/api/song/generate', button: 'Song generieren', prompt: 'warmer Techno mit Vocals' },
]) test(`${made.name}: ▶ hört nur der Halter; die Erzeugung liegt beim DJ und kommt über dessen Kanal auf Main`, async ({ browser }) => {
  const size = { viewport: { width: 1920, height: 1080 } }, tone = 3000;
  const ctx = [await newStudioContext(browser, size), await newStudioContext(browser, size), await newStudioContext(browser)];
  try {
    const dj = await openStudio(ctx[0]);
    await expect(rackRow(dj, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 30_000 });
    const main = await ctx[2].newPage();
    await main.addInitScript(listen);
    await main.goto('/master-out');
    await main.getByRole('button', { name: 'Main-Ausgabe aktivieren' }).click();
    await expect(main.getByText(/Backend-Main (verbunden|aktiv)/)).toBeVisible({ timeout: 30_000 });
    // Ersatz für den Musik-Server: ohne ihn ist „Song generieren“ gesperrt.
    await ctx[1].route('**/api/ai/fleet/status*', (r) => r.fulfill({ json: { aiMode: 'gpu', podStartTriggers: { mode: 'auto', pods: [{ pod: 'music', state: 'ready' }] }, podHealth: { roles: { music: { inRotation: true } } }, roleRouting: {} } }));
    const maker = await openStudio(ctx[1]);
    await maker.route(made.api, (r) => r.fulfill({ status: 200, contentType: 'audio/wav', body: wav({ bpm: 120, tone }, 12) }));
    await switchPluginOn(maker, made.id, made.name);
    if (made.prompt) await rackRow(maker, made.id).getByLabel('Song-Prompt').fill(made.prompt);
    await rackRow(maker, made.id).getByRole('button', { name: made.button }).click();
    const entry = dj.getByTestId('for-dj').locator('li').filter({ hasText: made.name });
    await expect(entry).toHaveCount(1, { timeout: 30_000 });

    await maker.getByRole('button', { name: `${made.name} vorhören`, exact: true }).click();
    await expect.poll(() => level(maker, tone), { timeout: 20_000, intervals: [150] }).toBeGreaterThan(-60);
    const [private_, atMain] = await Promise.all([loudest(maker, tone, 3000), loudest(main, tone, 5000)]);
    console.log(`${made.name} ▶: Halter ${private_.toFixed(1)} dB, Main ${atMain.toFixed(1)} dB`);
    expect(atMain).toBeLessThan(-90);
    await maker.getByRole('button', { name: `${made.name} Vorhören stoppen` }).click();

    await entry.getByRole('button', { name: 'Auf freien Kanal' }).click();
    const input = dj.getByLabel(/^Titel Kanal \d$/);
    const values = () => input.evaluateAll((els) => els.map((e) => (e as HTMLSelectElement).value));
    await expect.poll(async () => (await values()).findIndex(Boolean)).toBeGreaterThanOrEqual(0);
    await dj.waitForTimeout(2000);
    expect(await level(main, tone), 'geladen ist noch nicht gespielt').toBeLessThan(-90);
    await dj.getByLabel(`Kanal ${(await values()).findIndex(Boolean) + 1} auf Main spielen`).click();
    await expect.poll(() => level(main, tone), { timeout: 30_000, intervals: [150] }).toBeGreaterThan(-60);
    console.log(`nach dem Auflegen auf Main: ${(await loudest(main, tone, 1500)).toFixed(1)} dB`);
  } catch (e) {
    for (const c of ctx) for (const p of c.pages()) console.log(p.url(), (await p.locator('body').innerText().catch(() => '')).slice(0, 600));
    throw e;
  } finally { for (const c of ctx) await c.close().catch(() => undefined); }
});
