import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, rackRow } from './helpers/studioNav';

/**
 * Regie der Visuals (Betreiber 2026-12-29), ohne Sprachmodell: ein Titel mit ruhigem Anfang und Drop läuft auf Deck L.
 * Geprüft wird am Bild der Vorschau UND am Bild des Beamers (/visual-out), nicht nur am Zustand.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: WebGL-Effektkette, Autoplay-Schalter');
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(240_000);

const TITLE = { name: 'Regie-Test', url: '/api/media/r2/regie.wav', bpm: 120 };
const DROP_S = 16;

/** 90 s Mono-WAV mit 120 BPM: leiser Mittenton, ab `DROP_S` Kick und Bass in voller Lautstärke. */
function song(): Buffer {
  const sr = 24_000, n = sr * 90, out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24); out.writeUInt32LE(sr * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = i / sr, beat = s % 0.5, loud = s >= DROP_S;
    const v = 0.05 * Math.sin(2 * Math.PI * 440 * s) + (loud ? 0.35 : 0.06) * Math.exp(-beat * 12) * Math.sin(2 * Math.PI * 60 * beat)
      + (loud ? 0.35 * Math.sin(2 * Math.PI * 55 * s) + 0.15 * Math.sin(2 * Math.PI * 900 * s) + 0.1 * Math.sin(2 * Math.PI * 5000 * s) : 0);
    out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2);
  }
  return out;
}

interface Stats { steps: number; totalMs: number; maxMs: number; revision: number; source: string; look: { presetId: string; energy: string | null; effects: 'off' | 'auto' | Array<{ id: string }>; fadeS: number } | null }
const stats = (page: Page) => page.evaluate(() => {
  const s = (window as unknown as { __visualDirection?: Stats }).__visualDirection;
  return s ? (JSON.parse(JSON.stringify(s)) as Stats) : null;
});
const ids = (s: Stats | null) => (Array.isArray(s?.look?.effects) ? s.look.effects.map((e) => e.id).sort().join(' ') : String(s?.look?.effects));

async function enter(page: Page): Promise<void> {
  // Standbild-Verlauf von links dunkel nach rechts hell, für jede Szene derselbe: Szenenwechsel, Clipstelle und Rechnerlast
  // ändern am Bild nichts. Harte Kanten taugen hier nicht, weil die Spiegelachse des Effekts bis zu 3 % wandert.
  const clip = readFileSync(new URL('./fixtures/verlauf.webm', import.meta.url));
  const audio = song();
  await page.route('**/api/ai/vision/bank/**', (r) => r.fulfill({ status: 200, contentType: 'video/webm', body: clip }));
  await page.route('**/api/media/r2/**', (r) => r.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'cross-origin-resource-policy': 'same-origin' }, body: audio }));
  const rows = [{ id: TITLE.url, key: TITLE.url, title: TITLE.name, artist: 'Test', url: TITLE.url, name: TITLE.name, bpm: TITLE.bpm, category: 'Techno', genre: 'Techno' }];
  await page.route('**/api/library*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, music: rows, musicTracks: rows, tracks: rows, samples: [], items: rows }) }));
  await page.goto('/');
  await entryButton(page).click();
  await expect(rackRow(page, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 30_000 });
}

async function playTitle(page: Page): Promise<void> {
  const deck = page.getByTestId('deck-L');
  const pick = deck.getByLabel(/^Track laden auf Kanal 1 /);
  await pick.focus();
  await pick.selectOption(TITLE.url);
  await expect(deck.getByTitle('Beat Jump +16')).toBeEnabled({ timeout: 20_000 });
  await deck.getByTitle('PLAY/PAUSE (Deck)').click();
}

async function openVisuals(page: Page): Promise<void> {
  const toggle = page.getByLabel('Visual-Liveshow öffnen');
  await expect(toggle).toBeEnabled({ timeout: 30_000 });
  if ((await toggle.getAttribute('aria-pressed')) === 'true') await toggle.click();
  await toggle.click();
  await expect(page.getByRole('dialog', { name: 'Visual-Liveshow' })).toBeVisible();
}

/** Kleines Graubild (32×18) aus Canvas, Video oder MJPEG-Bild: genügt für „ist das Bild ein anderes?“. */
const picture = (page: Page, selector: string) => page.evaluate((sel) => {
  const el = [...document.querySelectorAll<HTMLElement>(sel)].find((e) => (e instanceof HTMLVideoElement ? e.videoWidth > 0 : true));
  if (!el) return null;
  const c = document.createElement('canvas');
  c.width = 32; c.height = 18;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(el as HTMLCanvasElement, 0, 0, 32, 18);
  const d = g.getImageData(0, 0, 32, 18).data;
  return Array.from({ length: 32 * 18 }, (_, i) => (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) / 255);
}, selector);
const CANVAS = '[data-testid="visual-canvas"]';
const BEAMER = 'video, img[alt^="Visual-Fallback"]';

/** Zeilen der Bildmitte; Titel und Logo stehen immer im oberen oder unteren Drittel. */
const MIDDLE = [6, 7, 8, 9, 10, 11];
/** Wie weit ist das Bild von Links-rechts-Symmetrie entfernt (0 = gespiegelt)? Median aus fünf Aufnahmen. */
async function asymmetry(page: Page, selector: string): Promise<number> {
  const values: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const p = await picture(page, selector);
    expect(p).not.toBeNull();
    let sum = 0;
    for (const y of MIDDLE) for (let x = 0; x < 16; x += 1) sum += Math.abs(p![y * 32 + x] - p![y * 32 + 31 - x]);
    values.push(sum / (MIDDLE.length * 16));
    await page.waitForTimeout(150);
  }
  return values.sort((x, y) => x - y)[2];
}

test.beforeEach(async () => { await resetSession(); });

test('Regie folgt der Musik, wirkt auf Vorschau und /visual-out, Handeingriff hat Vorrang, aus heißt aus', async ({ browser }) => {
  const host = await newStudioContext(browser, { viewport: { width: 1920, height: 1080 } });
  const beamer = await newStudioContext(browser, { viewport: { width: 1280, height: 720 } });
  try {
    const page = await host.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => { if (!/WebSocket closed without opened/.test(e.message)) errors.push(e.message); });
    await enter(page);
    await playTitle(page);
    await openVisuals(page);
    const dialog = page.getByRole('dialog', { name: 'Visual-Liveshow' });
    const canvas = page.getByTestId('visual-canvas');
    await expect(dialog).toHaveAttribute('data-direction', 'on');
    await dialog.getByLabel('Stream-Auflösung').selectOption('720p');
    await dialog.getByRole('button', { name: 'AN GHOSTUSER 6' }).click();
    const out = await beamer.newPage();
    await out.goto('/visual-out');
    const start = out.getByRole('button', { name: /aktivieren|starten/i });
    if (await start.isVisible().catch(() => false)) await start.click();

    // 1. Ruhiger Anfang, dann Drop: die Regie stellt von selbst um.
    await expect.poll(async () => (await stats(page))?.revision ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(canvas).toHaveAttribute('data-effects', /\S/, { timeout: 30_000 });
    const before = await stats(page);
    await expect.poll(async () => (await stats(page))?.look?.energy, { timeout: 60_000 }).toBe('hart');
    const drop = await stats(page);
    expect(drop!.source).toBe('rules');
    expect(ids(drop)).not.toBe(ids(before));
    expect(drop!.look!.presetId).not.toBe(before!.look!.presetId);
    await expect(dialog).toHaveAttribute('data-preset', drop!.look!.presetId);
    // Das Gezeichnete folgt der Vorgabe, nicht nur der Zustand.
    await expect.poll(async () => (await canvas.getAttribute('data-effects'))?.split(' ').sort().join(' ')).toBe(ids(await stats(page)));

    // 2. Textwunsch: dieselbe Änderung ist auf dem Beamer zu sehen.
    await expect.poll(() => picture(out, BEAMER).then((p) => p !== null && Math.max(...p) > 0.05), { timeout: 60_000 }).toBe(true);
    const wish = async (text: string) => {
      await dialog.getByLabel('Wunsch an die Regie').fill(text);
      await dialog.getByRole('button', { name: 'SENDEN' }).click();
    };
    await wish('ohne Effekte');
    await expect(canvas).toHaveAttribute('data-effects', '', { timeout: 15_000 });
    await expect(dialog.getByRole('status')).toContainText('ohne Effekte');
    // Der Verlauf ist ungespiegelt zu sehen, auf der Vorschau und (mit Übertragungsverzug) auf dem Beamer.
    // 0,3 wird erst nach dem Ende der Überblendung erreicht (fertig: rund 0,5), so misst niemand mitten im Übergang.
    const views = [[page, CANVAS], [out, BEAMER]] as const;
    const plain = [0, 0], mirrored = [1, 1];
    for (const [i, [p, sel]] of views.entries()) await expect.poll(async () => (plain[i] = await asymmetry(p, sel)), { timeout: 20_000 }).toBeGreaterThan(0.3);
    await wish('bitte spiegeln');
    await expect(canvas).toHaveAttribute('data-effects', 'mirrorquad', { timeout: 15_000 });
    for (const [i, [p, sel]] of views.entries()) await expect.poll(async () => (mirrored[i] = await asymmetry(p, sel)), { timeout: 20_000 }).toBeLessThan(plain[i] * 0.6);
    console.info(`[regie] Asymmetrie ohne Effekte / gespiegelt: Vorschau ${plain[0].toFixed(3)} / ${mirrored[0].toFixed(3)}, Beamer ${plain[1].toFixed(3)} / ${mirrored[1].toFixed(3)}`);
    await wish('spiel mir ein Lied');
    await expect(dialog.getByRole('status')).toContainText('Nicht verstanden');

    // 3. Handeingriff: sofort wirksam, und die Regie lässt ihn über weitere Entscheidungen stehen.
    await dialog.getByRole('button', { name: 'Film Noir' }).click();
    await expect(dialog).toHaveAttribute('data-preset', 'noir');
    await page.waitForTimeout(12_000);
    await expect(dialog).toHaveAttribute('data-preset', 'noir');
    expect((await stats(page))!.look!.presetId).toBe('noir');

    // 4. Last auf dem Hauptthread.
    const s = (await stats(page))!;
    console.info(`[regie] ${s.steps} Schritte, ${((s.totalMs / s.steps) * 1000).toFixed(1)} µs im Mittel, ${s.maxMs.toFixed(2)} ms höchstens`);
    expect(s.steps).toBeGreaterThan(50);
    expect(s.totalMs / s.steps).toBeLessThan(0.5);

    // 5. Regie aus: Schalter wirkt, der Stil bleibt in der Hand des Nutzers.
    await dialog.getByRole('button', { name: 'REGIE AN' }).click();
    await expect(dialog).toHaveAttribute('data-direction', 'off');
    const off = (await stats(page))!;
    await page.waitForTimeout(3_000);
    expect(await stats(page)).toMatchObject({ steps: off.steps, source: 'off', look: null });
    await dialog.getByRole('button', { name: 'REGIE AUS' }).click();
    await expect.poll(async () => (await stats(page))!.steps).toBeGreaterThan(off.steps);

    // 6. Visuals aus: nichts läuft mehr, auch keine Anfragen.
    await dialog.getByRole('button', { name: 'SCHLIESSEN' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await stats(page)).toBeNull();
    await page.waitForTimeout(500); // eine schon laufende Anfrage darf noch enden
    const late: string[] = [];
    page.on('request', (r) => { if (/\/api\/visual\/(director|pod|frame|status)/.test(r.url())) late.push(r.url()); });
    await page.waitForTimeout(3_000);
    expect(late).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await host.close();
    await beamer.close();
  }
});

test('Nur der Mixer-Halter führt Regie; die Einstellung liegt in der Session', async ({ browser }) => {
  const host = await newStudioContext(browser, { viewport: { width: 1440, height: 900 } });
  try {
    const page = await host.newPage();
    await enter(page);
    await openVisuals(page);
    const dialog = page.getByRole('dialog', { name: 'Visual-Liveshow' });
    await dialog.getByRole('button', { name: 'REGIE AN' }).click();
    await expect(dialog).toHaveAttribute('data-direction', 'off');
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('direction');
    await dialog.getByRole('button', { name: 'SCHLIESSEN' }).click();
    await openVisuals(page);
    await expect(dialog).toHaveAttribute('data-direction', 'off');
    // Ohne gültigen Halter nimmt der Server keine Modellfrage an.
    const denied = await page.evaluate(async () => (await fetch('/api/visual/director', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status);
    expect(denied).toBe(403);
  } finally {
    await host.close();
  }
});
