import { test, expect, type Locator, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, modeButton, openStudioMenu, rackRow } from './helpers/studioNav';

/**
 * Abnahme der DJ-Decks im Browser (TODO D1, D4, E2, E3, E4, G1, G2, G3, G4, K3).
 *
 * Geprüft wird, was wirklich aus dem Ausgang kommt: Beide Testtitel tragen ihre
 * Stelle im Klang. Ein Pilotton verrät die Rate (Tonhöhe = Tempo), ein zweiter Ton
 * steigt je Sekunde um 20 Hz und verrät die Position. Titel A liegt tief, Titel B
 * hoch – so sind zwei gleichzeitig laufende Decks im Spektrum getrennt lesbar.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter und Mehrkontext-Session');
test.use({ viewport: { width: 1920, height: 1080 }, launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(180_000);

const STEP_HZ = 20;
const A = { name: 'Testtitel A', url: '/api/media/r2/a.wav', bpm: 120, pilot: 200, base: 300 };
const B = { name: 'Testtitel B', url: '/api/media/r2/b.wav', bpm: 126, pilot: 2500, base: 3000 };
type Title = typeof A;

/** 60 s Mono-WAV: Kick auf jedem Beat, Pilotton, Positionston. */
function wav(t: Title): Buffer {
  const sr = 24_000, n = sr * 60, out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24); out.writeUInt32LE(sr * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const s = i / sr, beat = s % (60 / t.bpm);
    phase += (2 * Math.PI * (t.base + STEP_HZ * Math.floor(s))) / sr;
    const v = 0.08 * Math.sin(2 * Math.PI * t.pilot * s) + 0.08 * Math.sin(phase) + 0.4 * Math.exp(-beat * 40) * Math.sin(2 * Math.PI * 60 * beat);
    out.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return out;
}
const AUDIO: Record<string, Buffer> = { 'a.wav': wav(A), 'b.wav': wav(B) };

async function openStudio(page: Page): Promise<void> {
  // Jeden Anschluss an den Ausgang mithören (ohne ihn zu verändern).
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
    const taps: AnalyserNode[] = [];
    (window as unknown as { __taps: AnalyserNode[] }).__taps = taps;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      const res = connect.apply(this, args);
      if (args[0] === this.context.destination && !(this.context instanceof OfflineAudioContext)) {
        const tap = this.context.createAnalyser();
        tap.fftSize = 32768; tap.smoothingTimeConstant = 0;
        connect.call(this, tap);
        taps.push(tap);
      }
      return res;
    } as typeof AudioNode.prototype.connect;
  });
  await page.route('**/api/media/r2/**', (r) => {
    const body = AUDIO[new URL(r.request().url()).pathname.split('/').pop() ?? ''];
    return r.fulfill(body ? { status: 200, contentType: 'audio/wav', headers: { 'cross-origin-resource-policy': 'same-origin' }, body } : { status: 404 });
  });
  const rows = [A, B].map((t) => ({ id: t.url, key: t.url, name: t.name, title: t.name, artist: 'Test', url: t.url, bpm: t.bpm, category: 'Techno', genre: 'Techno' }));
  await page.route('**/api/library*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, music: rows, musicTracks: rows, tracks: rows, samples: [], items: rows }) }));
  await page.goto('/');
  await entryButton(page).click();
  await expect(rackRow(page, 'mixer')).toBeVisible({ timeout: 30_000 });
}

/** Rate und Position (s) eines Titels im Ausgangssignal; null = nicht zu hören. */
async function heard(page: Page, t: Title): Promise<{ rate: number; pos: number } | null> {
  return page.evaluate(({ pilot, base, step }) => {
    for (const tap of (window as unknown as { __taps: AnalyserNode[] }).__taps) {
      if (tap.context.state !== 'running') continue;
      const f = new Float32Array(tap.frequencyBinCount);
      tap.getFloatFrequencyData(f);
      const hz = tap.context.sampleRate / tap.fftSize;
      const peak = (lo: number, hi: number) => {
        let k = Math.ceil(lo / hz);
        for (let i = k; i <= hi / hz; i++) if (f[i] > f[k]) k = i;
        return { hz: k * hz, db: f[k] };
      };
      const p = peak(pilot * 0.915, pilot * 1.085);
      if (p.db < -60) continue;
      const rate = p.hz / pilot;
      const q = peak((base - step / 2) * rate, (base + step * 59.5) * rate);
      return { rate, pos: (q.hz / rate - base) / step };
    }
    return null;
  }, { pilot: t.pilot, base: t.base, step: STEP_HZ });
}
const pos = async (page: Page, t: Title): Promise<number> => (await heard(page, t))?.pos ?? -1;
/** Das Messfenster ist 0,7 s lang: erst danach ist ein Sprung oder STOP vollständig im Bild. */
const settle = (page: Page) => page.waitForTimeout(900);
/** Kleinste und größte gehörte Position über `ms`. */
async function range(page: Page, t: Title, ms: number): Promise<{ lo: number; hi: number }> {
  let lo = Infinity, hi = -Infinity;
  for (const end = Date.now() + ms; Date.now() < end;) {
    const p = await pos(page, t);
    if (p >= 0) { lo = Math.min(lo, p); hi = Math.max(hi, p); }
    await page.waitForTimeout(120);
  }
  return { lo, hi };
}

const deck = (page: Page, side: 'L' | 'R'): Locator => page.getByTestId(`deck-${side}`);
const play = (page: Page, side: 'L' | 'R') => deck(page, side).getByTitle('PLAY/PAUSE (Deck)').click();
const deckBpm = async (page: Page, side: 'L' | 'R'): Promise<number> =>
  Number(await deck(page, side).locator('.am-cdjinfo div').filter({ hasText: 'DECK BPM' }).locator('b').innerText());
const tempo = (page: Page, side: 'L' | 'R') => deck(page, side).getByLabel('Tempo-Fader ±8 %');

async function load(page: Page, side: 'L' | 'R', channel: number, t: Title): Promise<void> {
  if (side === 'R') await deck(page, 'R').getByRole('button', { name: 'CDJ', exact: true }).click();
  const pick = deck(page, side).getByLabel(`Track laden auf Kanal ${channel}`, { exact: true });
  await pick.focus();
  await pick.selectOption(t.url);
  await expect(deck(page, side).getByTitle('Beat Jump +16')).toBeEnabled({ timeout: 20_000 });
}
async function twoDecks(page: Page): Promise<void> {
  await expect(rackRow(page, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 20_000 });
  await expect(page.getByTestId('mixer-desk')).toBeVisible();
  await load(page, 'L', 1, A);
  await load(page, 'R', 2, B);
  // Das Beat-Raster kommt aus der Analyse; erst dann stehen BPM und Phase.
  await expect.poll(() => deckBpm(page, 'L'), { timeout: 20_000 }).toBeCloseTo(A.bpm, 0);
  await expect.poll(() => deckBpm(page, 'R'), { timeout: 20_000 }).toBeCloseTo(B.bpm, 0);
}

test.beforeEach(async () => { await resetSession(); });

test('D1: zwei Titel auf zwei Decks mit eigenem Abspielkopf; Pause trifft nur ein Deck, STOP beide', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  await expect(page.getByLabel('Titel Kanal 1')).toHaveValue(A.url);
  await expect(page.getByLabel('Titel Kanal 2')).toHaveValue(B.url);

  await play(page, 'L');
  await page.waitForTimeout(4000);
  await play(page, 'R');
  await settle(page);
  const a = await pos(page, A), b = await pos(page, B);
  expect(a - b, `Decks laufen versetzt (A ${a.toFixed(1)} s, B ${b.toFixed(1)} s)`).toBeGreaterThan(3);
  expect(b).toBeGreaterThanOrEqual(-0.2);

  await play(page, 'L');
  await settle(page);
  expect(await heard(page, A), 'Deck L ist in Pause').toBeNull();
  const b1 = await pos(page, B);
  await page.waitForTimeout(3000);
  expect(await pos(page, B) - b1, 'Deck R läuft weiter').toBeGreaterThan(1.5);

  // L nimmt an seiner eigenen Stelle wieder auf.
  await play(page, 'L');
  await settle(page);
  expect(Math.abs(await pos(page, A) - a)).toBeLessThan(4);

  await page.getByRole('button', { name: '■ STOP' }).first().click();
  await settle(page);
  expect(await heard(page, A)).toBeNull();
  expect(await heard(page, B)).toBeNull();
});

test('Pult: ein eingeschaltetes Plugin reißt den laufenden Titel nicht ab, ▶/■ am Kanal und Undo wirken', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  await play(page, 'L');
  await page.waitForTimeout(4000);
  const before = await pos(page, A);
  await modeButton(page, 'dropMONK').click();
  await expect(rackRow(page, 'drop')).toHaveAttribute('data-plugin-mode', 'ON');
  await expect(page.getByRole('button', { name: 'dropMONK aus dem Main nehmen', exact: true })).toBeVisible();
  await settle(page);
  // Plugins belegen keinen Kanal: die beiden Titel liegen unverändert.
  await expect(page.getByLabel('Titel Kanal 1')).toHaveValue(A.url);
  await expect(page.getByLabel('Titel Kanal 2')).toHaveValue(B.url);
  const after = await pos(page, A);
  expect(after, 'Deck L läuft an derselben Stelle weiter').toBeGreaterThan(before);
  expect(after - before).toBeLessThan(12);
  await page.getByRole('button', { name: '■ STOP' }).first().click();
  await settle(page);
  expect(await heard(page, A)).toBeNull();

  await page.getByLabel('Kanal 1 auf Main spielen').click();
  await settle(page);
  expect(await pos(page, A)).toBeGreaterThanOrEqual(-0.2);
  await page.getByLabel('Kanal 1 stoppen').click();
  await settle(page);
  expect(await heard(page, A)).toBeNull();

  // Titel vom Kanal nehmen und zurückholen: er liegt wieder bereit und klingt.
  await page.waitForTimeout(1500);
  await page.getByLabel('Titel Kanal 1').selectOption('');
  await page.waitForTimeout(1500);
  await page.getByTestId('mixer-desk').getByText('mixerMONK · 8 CH').click();
  await page.keyboard.press('Control+KeyZ');
  await expect(page.getByLabel('Titel Kanal 1')).toHaveValue(A.url);
  await page.waitForTimeout(1000);
  await page.getByLabel('Kanal 1 auf Main spielen').click();
  await settle(page);
  expect(await heard(page, A)).not.toBeNull();
});

test('E2/E3: Tempo-Fader stellt nur sein Deck; SYNC folgt dem Master-Deck, Master geht beim Stopp über', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  const project = page.getByLabel('Tempo', { exact: true });
  const projectBpm = await project.innerText();
  await play(page, 'L'); await play(page, 'R');
  await settle(page);
  expect((await heard(page, A))?.rate).toBeCloseTo(1, 1);

  await tempo(page, 'L').fill('0.5');
  await settle(page);
  const [a, b] = [await heard(page, A), await heard(page, B)];
  expect(a?.rate ?? 0, 'Deck L klingt 4 % schneller').toBeGreaterThan(1.03);
  expect(a?.rate ?? 9).toBeLessThan(1.05);
  expect(Math.abs((b?.rate ?? 0) - 1), 'Deck R unverändert').toBeLessThan(0.003);
  expect(await deckBpm(page, 'L')).toBeCloseTo(A.bpm * 1.04, 1);
  expect(await deckBpm(page, 'R')).toBeCloseTo(B.bpm, 1);
  await expect(deck(page, 'L').getByText('+4.0%')).toBeVisible();
  await expect(project).toHaveText(projectBpm);

  await page.getByTestId('deck-master-btn-L').click();
  await expect(page.getByTestId('deck-master-L')).toBeVisible();
  await deck(page, 'R').getByRole('button', { name: 'SYNC', exact: true }).click();
  await settle(page);
  const target = await deckBpm(page, 'L');
  expect(Math.abs(await deckBpm(page, 'R') - target), 'R übernimmt die BPM von L').toBeLessThan(0.11);
  expect(Math.abs(((await heard(page, B))?.rate ?? 0) - target / B.bpm), 'und klingt auch so').toBeLessThan(0.004);
  await expect(project).toHaveText(projectBpm);

  await play(page, 'L');
  await expect(page.getByTestId('deck-master-R')).toBeVisible();
  await expect(page.getByTestId('deck-master-L')).toHaveCount(0);
});

test('F2: Key Lock hält die Tonhöhe bei verändertem Tempo, mit Rubber Band im Worklet', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  await play(page, 'L');
  await settle(page);
  type Engine = { deckSetKeyLock(side: 'L', on: boolean): void; v2LiveSink: { keyLockEngine: string } };
  const engine = () => page.evaluate(() => (window as unknown as { __audioMonastry: { audioEngine: Engine } }).__audioMonastry.audioEngine.v2LiveSink.keyLockEngine);
  await expect.poll(engine).toBe('rubberband');
  await tempo(page, 'L').fill('0.5');
  await settle(page);
  expect((await heard(page, A))?.rate ?? 0, 'ohne Key Lock steigt die Tonhöhe').toBeGreaterThan(1.03);
  await page.evaluate(() => (window as unknown as { __audioMonastry: { audioEngine: Engine } }).__audioMonastry.audioEngine.deckSetKeyLock('L', true));
  await settle(page);
  expect(Math.abs(((await heard(page, A))?.rate ?? 0) - 1), 'mit Key Lock bleibt sie').toBeLessThan(0.01);
});

test('G1/G2: Loop In/Out, halbieren, verdoppeln, verlassen und Beat Jump sind im Ton zu hören', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  const L = deck(page, 'L');
  await play(page, 'L'); await play(page, 'R');
  await page.waitForTimeout(2000);
  await L.getByTitle('Loop In', { exact: true }).click();
  await page.waitForTimeout(4000);
  await L.getByTitle(/^Loop Out/).click();
  await settle(page);
  const b0 = await pos(page, B);
  const full = await range(page, A, 8000);
  expect(full.hi - full.lo, 'Loop über rund 4 s').toBeGreaterThan(2.5);
  expect(full.hi - full.lo).toBeLessThan(6);
  expect(await pos(page, B) - b0, 'das andere Deck läuft ohne Loop weiter').toBeGreaterThan(5);

  await L.getByTitle(/^Loop halbieren/).click();
  await L.getByTitle(/^Loop halbieren/).click();
  await page.waitForTimeout(1500);
  const quarter = await range(page, A, 4000);
  expect(quarter.hi - quarter.lo, 'zweimal halbiert: rund 1 s').toBeLessThan(2.2);
  expect(quarter.lo).toBeGreaterThan(full.lo - 1.1);

  await L.getByTitle(/^Loop verdoppeln/).click();
  await L.getByTitle(/^Loop verdoppeln/).click();
  await page.waitForTimeout(1500);
  const again = await range(page, A, 8000);
  expect(again.hi - again.lo, 'zweimal verdoppelt: wieder rund 4 s').toBeGreaterThan(2.5);

  await L.getByRole('button', { name: 'EXIT', exact: true }).click();
  await page.waitForTimeout(6000);
  expect(await pos(page, A), 'nach EXIT läuft es über das Loop-Ende hinaus').toBeGreaterThan(again.hi + 0.5);
  const shown = (await L.locator('.am-cdjinfo div').filter({ hasText: 'ZEIT' }).locator('b').innerText()).split(':').map(Number);
  expect(Math.abs(shown[0] * 60 + shown[1] - await pos(page, A)), 'die Anzeige zeigt die Stelle, die klingt').toBeLessThan(3);

  const before = await pos(page, A);
  await L.getByTitle('Beat Jump +16').click(); // 16 Beats bei 120 BPM = 8 s
  await settle(page);
  const after = await pos(page, A);
  expect(after - before).toBeGreaterThan(7);
  expect(after - before).toBeLessThan(11);
  await L.getByTitle('Beat Jump -16').click();
  await settle(page);
  expect(await pos(page, A) - after).toBeLessThan(-5);
});

test('K3: Hot Cues, Loops und Undo/Redo per Tastatur; Textfelder behalten ihr eigenes Undo', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  const L = deck(page, 'L');
  await play(page, 'L');
  await page.waitForTimeout(2500);
  await page.keyboard.press('Digit1'); // setzt Hot Cue A
  await expect(L.getByTitle(/^Hot Cue A anspielen/)).toBeVisible();
  await settle(page);
  const cueAt = await pos(page, A);
  await page.waitForTimeout(5000);
  await page.keyboard.press('Digit1'); // springt zurück
  await settle(page);
  expect(Math.abs(await pos(page, A) - cueAt), 'Hot Cue A springt an die gesetzte Stelle').toBeLessThan(2.1);
  await expect(deck(page, 'R').getByTitle(/^Hot Cue A setzen/)).toBeVisible();

  await page.keyboard.press('KeyI');
  await page.waitForTimeout(2000);
  await page.keyboard.press('KeyO');
  await expect(L.getByRole('button', { name: 'EXIT', exact: true })).toBeVisible();
  await page.keyboard.press('KeyL');
  await expect(L.getByRole('button', { name: 'RELOOP', exact: true })).toBeVisible();

  // Undo trifft das zuletzt bediente Plugin (Mixer).
  const quant = L.getByTitle(/^Quantisieren/);
  await page.waitForTimeout(1500);
  await quant.click();
  await expect(quant).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(1500);
  await page.keyboard.press('Control+KeyZ');
  await expect(quant).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Control+Shift+KeyZ');
  await expect(quant).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Control+KeyZ');
  await expect(quant).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Control+KeyY');
  await expect(quant).toHaveAttribute('aria-pressed', 'true');

  // Im Textfeld gehört Strg+Z dem Browser.
  const field = page.locator('textarea:visible, input[type="text"]:visible, input:not([type]):visible').first();
  await field.click();
  await page.keyboard.type('abc');
  await page.keyboard.press('Control+KeyZ');
  await expect(field).not.toHaveValue('abc');
  await expect(quant).toHaveAttribute('aria-pressed', 'true');
});

test('D4: Deck-Stand übersteht die Übergabe des Mixers an einen zweiten Browser', async ({ browser }) => {
  const options = { viewport: { width: 1920, height: 1080 } };
  const ctxA = await newStudioContext(browser, options), ctxB = await newStudioContext(browser, options);
  try {
    const one = await ctxA.newPage(), two = await ctxB.newPage();
    await openStudio(one);
    await twoDecks(one);
    await openStudio(two);
    const L = deck(one, 'L');
    await play(one, 'L');
    await one.waitForTimeout(5000);
    await L.getByTitle(/^Hot Cue A setzen/).click();
    await settle(one);
    const cueAt = await pos(one, A);
    await L.getByTitle('Auto-Loop 4 Beats').click();
    await L.getByRole('button', { name: 'SAVE', exact: true }).click();
    await L.getByRole('button', { name: 'EXIT', exact: true }).click();
    await L.getByTitle(/^Quantisieren/).click();
    await tempo(one, 'L').fill('0.5');
    await one.getByTestId('deck-master-btn-L').click();
    await one.waitForTimeout(1500);

    const transfer = one.getByLabel('mixerMONK übergeben');
    await transfer.selectOption(await transfer.locator('option').nth(1).getAttribute('value') as string);
    await expect(rackRow(two, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 15_000 });
    await expect(L.getByTitle('PLAY/PAUSE (Deck)')).toBeDisabled();

    // Beim Nicht-Halter ist das Pult zugeklappt.
    const unfold = two.getByRole('button', { name: 'mixerMONK aufklappen' });
    if (await unfold.isVisible()) await unfold.click();
    const L2 = deck(two, 'L');
    await expect(two.getByLabel('Titel Kanal 1')).toHaveValue(A.url);
    await expect(two.getByLabel('Titel Kanal 2')).toHaveValue(B.url);
    await expect(tempo(two, 'L')).toHaveValue('0.5');
    await expect(L2.getByTitle(/^Hot Cue A anspielen/)).toBeVisible();
    await expect(L2.getByTitle(/^Loop 1 abrufen/)).toBeVisible();
    await expect(L2.getByTitle(/^Quantisieren/)).toHaveAttribute('aria-pressed', 'true');
    await expect(two.getByTestId('deck-master-L')).toBeVisible();

    // Die Titel liegen beim neuen Halter von selbst auf den Kanälen; Cue, Rate und Loop gelten sofort.
    await expect(L2.getByTitle('Beat Jump +16')).toBeEnabled({ timeout: 20_000 });
    await L2.getByTitle(/^Hot Cue A anspielen/).click();
    await settle(two);
    const h = await heard(two, A);
    expect(Math.abs((h?.pos ?? -9) - cueAt), 'Hot Cue sitzt an derselben Stelle').toBeLessThan(2.1);
    expect(h?.rate ?? 0, 'Rate von Deck L übernommen').toBeGreaterThan(1.03);
    await L2.getByTitle(/^Loop 1 abrufen/).click();
    await two.waitForTimeout(1500);
    const loop = await range(two, A, 5000);
    expect(loop.hi - loop.lo, 'gespeicherter Loop über 4 Beats = 2 s').toBeLessThan(3.2);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test('DJ-Ansicht: laden, spielen, anhalten, Crossfader, ALLES STOPP', async ({ page }) => {
  await openStudio(page);
  await expect(rackRow(page, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 20_000 });
  await page.getByRole('button', { name: 'DJ-ANSICHT' }).click();
  const view = page.getByRole('dialog', { name: 'DJ-Ansicht' });
  await view.getByRole('button', { name: /Testtitel A auf Deck 1 laden/ }).click();
  await view.getByRole('button', { name: /Testtitel B auf Deck 2 laden/ }).click();
  await view.getByRole('button', { name: 'Deck 1 abspielen' }).click({ timeout: 20_000 });
  await view.getByRole('button', { name: 'Deck 2 abspielen' }).click({ timeout: 20_000 });
  await settle(page);
  expect(await heard(page, A)).not.toBeNull();
  expect(await heard(page, B)).not.toBeNull();
  await view.getByRole('button', { name: 'Deck 2 anhalten' }).click();
  await settle(page);
  expect(await heard(page, B), 'Deck 2 steht').toBeNull();
  expect(await heard(page, A), 'Deck 1 läuft').not.toBeNull();
  const xf = (await view.getByRole('slider', { name: /Crossfader/ }).boundingBox())!;
  await page.mouse.move(xf.x + xf.width / 2, xf.y + xf.height / 2);
  await page.mouse.down();
  await page.mouse.move(xf.x + xf.width - 2, xf.y + xf.height / 2, { steps: 8 });
  await page.mouse.up();
  await settle(page);
  expect(await heard(page, A), 'Crossfader ganz auf Deck 2').toBeNull();
  await view.getByRole('button', { name: 'Deck 2 abspielen' }).click();
  await settle(page);
  expect(await heard(page, B)).not.toBeNull();
  await view.getByRole('button', { name: 'ALLES STOPP' }).click();
  await settle(page);
  expect(await heard(page, B)).toBeNull();
});

/** Differenz zwischen gespielter Strecke und verstrichener Zeit (s) über `action`; 0 = lief normal weiter. */
async function drift(page: Page, t: Title, action: () => Promise<void>): Promise<number> {
  const p0 = await pos(page, t), t0 = Date.now();
  await action();
  await settle(page);
  return (await pos(page, t) - p0) - (Date.now() - t0) / 1000;
}

test('E4: Jogwheel schiebt nur sein Deck an (Nudge) und scratcht im Scratch-Modus', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  const project = page.getByLabel('Tempo', { exact: true });
  const projectBpm = await project.innerText();
  await play(page, 'L'); await play(page, 'R');
  await settle(page);
  const jog = (await deck(page, 'L').getByTestId('deck-jog').boundingBox())!;
  const cx = jog.x + jog.width / 2, cy = jog.y + jog.height / 2, r = Math.min(jog.width, jog.height) / 2;

  // Nudge: 120 px ziehen = +4 %, Loslassen stellt zurück.
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy, { steps: 4 });
  await settle(page);
  expect((await heard(page, A))?.rate ?? 0, 'Nudge klingt 4 % schneller').toBeGreaterThan(1.03);
  expect(Math.abs(((await heard(page, B))?.rate ?? 0) - 1), 'das andere Deck bleibt').toBeLessThan(0.003);
  await expect(project).toHaveText(projectBpm);
  await page.mouse.up();
  await settle(page);
  expect(Math.abs(((await heard(page, A))?.rate ?? 0) - 1), 'nach dem Loslassen wieder normal').toBeLessThan(0.003);

  // Scratch: die Rate folgt der Drehung, ein ruhender Teller bremst.
  await deck(page, 'L').getByTitle(/^Jog-Modus/).click();
  const b0 = await pos(page, B), tb = Date.now();
  const turned = await drift(page, A, async () => {
    await page.mouse.move(cx + r * 0.5, cy);
    await page.mouse.down();
    const from = Date.now();
    for (let sec = 0; sec < 5; sec = (Date.now() - from) / 1000) {
      const a = 2 * Math.PI * (100 / 3 / 60) * 2 * sec; // doppelte Nenndrehzahl
      await page.mouse.move(cx + r * 0.5 * Math.cos(a), cy + r * 0.5 * Math.sin(a));
      await page.waitForTimeout(20);
    }
    await page.mouse.up();
  });
  expect(turned, 'doppelte Drehzahl: rund 5 s Vorsprung').toBeGreaterThan(3);
  expect(turned).toBeLessThan(6.5);
  const held = await drift(page, A, async () => {
    await page.mouse.move(cx + r * 0.5, cy);
    await page.mouse.down();
    await page.waitForTimeout(5000);
    await page.mouse.up();
  });
  expect(held, 'ruhende Hand auf dem Teller: der Titel bleibt zurück').toBeLessThan(-2.5);
  expect(Math.abs(((await heard(page, A))?.rate ?? 0) - 1), 'danach wieder Normaltempo').toBeLessThan(0.003);
  expect(Math.abs(await pos(page, B) - b0 - (Date.now() - tb) / 1000), 'Deck R lief durch').toBeLessThan(1.6);
  await expect(project).toHaveText(projectBpm);
});

test('G3: Slip – Hot Cue halten, Loop und Scratch enden an der Schattenposition', async ({ page }) => {
  await openStudio(page);
  await twoDecks(page);
  const L = deck(page, 'L');
  await play(page, 'L');
  await page.waitForTimeout(1500);
  await L.getByTitle(/^Hot Cue A setzen/).click();
  await settle(page);
  const cueAt = await pos(page, A);
  await page.waitForTimeout(8000);
  await L.getByTitle(/^Slip:/).click();
  const cue = (await L.getByTitle(/^Hot Cue A anspielen/).boundingBox())!;
  const holdCue = async (check: () => Promise<void>) => {
    await page.mouse.move(cue.x + cue.width / 2, cue.y + cue.height / 2);
    await page.mouse.down();
    await settle(page);
    await check();
    await page.waitForTimeout(1500);
    await page.mouse.up();
  };

  const afterCue = await drift(page, A, () => holdCue(async () => {
    expect(Math.abs(await pos(page, A) - cueAt), 'gehalten klingt der Hot Cue').toBeLessThan(2.1);
    await expect(page.getByTestId('deck-slip-L')).toBeVisible();
  }));
  expect(Math.abs(afterCue), 'losgelassen geht es am Schatten weiter').toBeLessThan(1.6);
  await expect(page.getByTestId('deck-slip-L')).toHaveCount(0);

  // Loop über 2 s, darin der Hot Cue: er klingt, danach läuft der Loop weiter.
  const afterLoop = await drift(page, A, async () => {
    await L.getByTitle('Auto-Loop 4 Beats').click();
    await settle(page);
    const loop = await range(page, A, 3000);
    expect(loop.hi - loop.lo).toBeLessThan(3.2);
    await holdCue(async () => { expect(Math.abs(await pos(page, A) - cueAt), 'Hot Cue klingt auch aus dem Loop heraus').toBeLessThan(2.1); });
    await settle(page);
    const again = await range(page, A, 3000);
    expect(again.lo, 'losgelassen läuft der Loop weiter').toBeGreaterThan(loop.lo - 1.1);
    expect(again.hi).toBeLessThan(loop.hi + 1.1);
    await L.getByRole('button', { name: 'EXIT', exact: true }).click();
  });
  expect(Math.abs(afterLoop), 'EXIT springt an den Schatten').toBeLessThan(1.6);

  // Scratch mit Slip: ruhende Hand kostet keine Zeit.
  await L.getByTitle(/^Jog-Modus/).click();
  const jog = (await L.getByTestId('deck-jog').boundingBox())!;
  const afterScratch = await drift(page, A, async () => {
    await page.mouse.move(jog.x + jog.width / 2 + 10, jog.y + jog.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(5000);
    await page.mouse.up();
  });
  expect(Math.abs(afterScratch), 'Scratch endet am Schatten').toBeLessThan(1.6);
});

/** Nachgestellter Web-MIDI-Eingang; `midi(...)` schickt Bytes wie ein Controller. */
async function fakeMidi(page: Page): Promise<(...messages: number[][]) => Promise<void>> {
  await page.addInitScript(() => {
    class Port extends EventTarget {
      id = 'e2e-controller'; name = 'E2E Controller'; manufacturer = 'Test'; version = '1';
      type = 'input'; state = 'connected'; connection = 'open';
      onmidimessage: ((e: Event) => void) | null = null;
      onstatechange = null;
      open() { return Promise.resolve(this); }
      close() { return Promise.resolve(this); }
    }
    const port = new Port();
    (window as unknown as { __midi: (m: number[][]) => void }).__midi = (messages) => {
      for (const m of messages) {
        const e = Object.assign(new Event('midimessage'), { data: new Uint8Array(m) });
        port.onmidimessage?.(e);
        port.dispatchEvent(e);
      }
    };
    navigator.requestMIDIAccess = (async () => Object.assign(new EventTarget(), {
      inputs: new Map([[port.id, port]]), outputs: new Map(), sysexEnabled: true, onstatechange: null,
    })) as unknown as typeof navigator.requestMIDIAccess;
  });
  return (...messages) => page.evaluate((m) => (window as unknown as { __midi: (m: number[][]) => void }).__midi(m), messages);
}

test('G4: gelernte MIDI-Ziele steuern das Deck hörbar, auch bei geschlossenen Einstellungen', async ({ page }) => {
  const midi = await fakeMidi(page);
  await openStudio(page);
  await twoDecks(page);
  const on = (n: number, v = 127) => [0x90, n, v];
  const off = (n: number) => [0x80, n, 64]; // echte Controller schicken beim Loslassen eine Release-Velocity mit
  const cc = (n: number, v: number) => [0xb0, n, v];
  const press = (n: number) => midi(on(n), off(n)); // kurzer Druck: beide Nachrichten direkt hintereinander

  await openStudioMenu(page);
  await page.getByLabel('Audio / I-O Einstellungen öffnen').click();
  await page.getByRole('button', { name: /CONTROLLER-DASHBOARD/ }).click();
  const learn = async (target: string, message: number[]) => {
    const rules = page.getByRole('button', { name: /^Mapping .* löschen$/ });
    const n = await rules.count();
    await page.getByLabel('Mapping-Ziel').fill(target);
    await page.getByRole('button', { name: 'LEARN', exact: true }).click();
    await midi(message);
    await expect(rules).toHaveCount(n + 1);
  };
  await learn('deck.L.play', on(10));
  await learn('deck.L.cue', on(11));
  await learn('deck.L.hotCueA', on(12, 40));
  await learn('deck.L.hotCueB', on(13, 40));
  await learn('deck.L.loopIn', on(14));
  await learn('deck.L.loopOut', on(15));
  await learn('deck.L.loopToggle', on(16));
  await learn('deck.L.beatJumpFwd16', on(17));
  await learn('deck.L.keyLock', cc(18, 127));
  await learn('deck.L.tempo', cc(10, 64)); // gleiche Nummer wie die Play-Taste, aber CC
  await learn('deck.L.jog', cc(20, 64));
  await learn('deck.L.slip', cc(21, 127));
  await page.keyboard.press('Escape');
  const close = page.getByRole('button', { name: /^(Schließen|Einstellungen schließen)$/ }).first();
  if (await page.getByLabel('Mapping-Ziel').isVisible()) await close.click();
  await expect(page.getByLabel('Mapping-Ziel')).toHaveCount(0);
  await midi(cc(18, 0), cc(21, 0), cc(10, 64));

  const L = deck(page, 'L');
  await press(10);
  await settle(page);
  expect(await heard(page, A), 'Play startet das Deck').not.toBeNull();
  expect(await heard(page, B), 'nur dieses').toBeNull();

  // Tempo-Fader 127 = +8 %: Tonhöhe steigt, mit Key Lock bleibt sie.
  await midi(cc(10, 96));
  await settle(page);
  expect((await heard(page, A))?.rate ?? 0, 'Tempo-Regler').toBeGreaterThan(1.03);
  await midi(cc(18, 127));
  await settle(page);
  expect(Math.abs(((await heard(page, A))?.rate ?? 0) - 1), 'Key Lock').toBeLessThan(0.01);
  await midi(cc(18, 0), cc(10, 64));
  await settle(page);

  // Jog ohne Berührung = Nudge.
  await midi(cc(20, 127));
  await settle(page);
  expect((await heard(page, A))?.rate ?? 0, 'Jog schiebt an').toBeGreaterThan(1.03);
  await midi(cc(20, 64));
  await settle(page);

  // Zwei Pads = zwei verschiedene Hot Cues, unabhängig von der Anschlagstärke.
  await press(12);
  await settle(page);
  const cueA = await pos(page, A);
  await expect(L.getByTitle(/^Hot Cue A anspielen/)).toBeVisible();
  await page.waitForTimeout(3000);
  await press(13);
  await expect(L.getByTitle(/^Hot Cue B anspielen/)).toBeVisible();

  // Beat Jump springt je Druck einmal (16 Beats = 8 s), nicht noch einmal beim Loslassen.
  const jump = await drift(page, A, () => press(17));
  expect(jump, 'Beat Jump +16').toBeGreaterThan(6.5);
  expect(jump).toBeLessThan(9.5);

  await midi(on(12, 5));
  await settle(page);
  expect(Math.abs(await pos(page, A) - cueA), 'Hot Cue A springt').toBeLessThan(2.1);
  await midi(off(12));

  // Loop In/Out: Loslassen von OUT darf den Loop nicht verlängern, EXIT nicht wieder einschalten.
  await midi(on(14));
  await page.waitForTimeout(300);
  await midi(off(14));
  await page.waitForTimeout(2500);
  await press(15);
  await settle(page);
  const loop = await range(page, A, 5000);
  expect(loop.hi - loop.lo, 'Loop über rund 3 s').toBeLessThan(4.5);
  await press(16);
  await expect(L.getByRole('button', { name: 'RELOOP', exact: true })).toBeVisible();
  await page.waitForTimeout(5000);
  expect(await pos(page, A), 'EXIT verlässt den Loop').toBeGreaterThan(loop.hi + 0.5);

  // Slip + gehaltener Hot Cue: Loslassen kehrt an den Schatten zurück.
  await midi(cc(21, 127));
  await expect(L.getByTitle(/^Slip:/)).toHaveAttribute('aria-pressed', 'true');
  const slip = await drift(page, A, async () => {
    await midi(on(12));
    await settle(page);
    expect(Math.abs(await pos(page, A) - cueA)).toBeLessThan(2.1);
    await midi(off(12));
  });
  expect(Math.abs(slip), 'Slip-Hot-Cue per MIDI').toBeLessThan(1.6);

  // CUE im Spielen: zurück zum Cue-Punkt und Pause.
  await press(11);
  await settle(page);
  expect(await heard(page, A)).toBeNull();
});

for (const { name, platform, undo, foreign } of [
  { name: 'Strg', platform: null, undo: 'Control+KeyZ', foreign: 'Meta+KeyZ' },
  { name: '⌘ auf dem Mac', platform: 'MacIntel', undo: 'Meta+KeyZ', foreign: 'Control+KeyZ' },
]) {
  test(`K3: Undo mit ${name} ohne Ziel, im contenteditable und beim KI-delegierten Plugin`, async ({ page }) => {
    if (platform) await page.addInitScript((p) => Object.defineProperty(navigator, 'platform', { get: () => p }), platform);
    await openStudio(page);
    const notice = page.getByTestId('shortcut-notice');
    const band = rackRow(page, 'effect').getByRole('slider').first();

    // Nichts geändert: Hinweis statt stiller Taste.
    await page.keyboard.press(undo);
    await expect(notice).toContainText(/^(Nichts zum Rückgängigmachen|Rückgängig\/Wiederholen: )/);
    await expect(notice).toHaveCount(0, { timeout: 15_000 });

    await modeButton(page, 'effectMONK').click();
    await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 15_000 });
    const before = await band.getAttribute('aria-valuenow');
    await band.focus();
    await page.keyboard.press('ArrowUp');
    await expect(band).not.toHaveAttribute('aria-valuenow', before as string);
    const changed = await band.getAttribute('aria-valuenow') as string;
    await page.waitForTimeout(1500);

    // Die Taste der anderen Plattform und ein bearbeitbares Feld lassen das Plugin in Ruhe.
    await page.keyboard.press(foreign);
    await page.evaluate(() => {
      const el = Object.assign(document.createElement('div'), { id: 'e2e-edit', contentEditable: 'true' });
      el.innerHTML = '<b>Text</b>';
      document.querySelector('#rack-effect')!.append(el);
      el.focus();
    });
    await page.keyboard.press(undo);
    await page.waitForTimeout(1000);
    await expect(band).toHaveAttribute('aria-valuenow', changed);
    await expect(notice).toHaveCount(0);
    await page.evaluate(() => document.getElementById('e2e-edit')!.remove());

    // KI-gesteuert: der Lock ist frei, die eigene Delegation gilt weiter.
    await modeButton(page, 'effectMONK', 'KI-gesteuert').click();
    await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-mode', 'AI', { timeout: 15_000 });
    await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-owner', 'none');
    await page.keyboard.press(undo);
    await expect(band).toHaveAttribute('aria-valuenow', before as string);
    await modeButton(page, 'effectMONK', 'Aus').click();
    await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-mode', 'OFF', { timeout: 15_000 });
  });
}
