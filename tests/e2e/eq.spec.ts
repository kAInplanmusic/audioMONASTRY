import { test, expect, type Page } from '@playwright/test';
import { resetSession } from './helpers/studioAuth';
import { entryButton, modeButton, rackRow, switchPluginOff } from './helpers/studioNav';
import { EQ_BANDS } from '../../shared/eqBands';
import { eqForeignLoad, eqTerminalCurveDb } from '../../src/components/eqTerminalCurve';

/**
 * Abnahme eqMONK im Browser (TODO 2.4 C1, C2, C4, C6), dazu die Regler von
 * effectMONK und dspMONK: Bedienung über die
 * Oberfläche, Messung am Ausgang des Monitors. Der Testtitel enthält feste leise
 * Töne; aus der Pegeländerung je Ton gegen „alles flach“ ergibt sich der
 * Frequenzgang, der wirklich zu hören ist.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter');
test.use({ viewport: { width: 1920, height: 1080 }, launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(120_000);

const TONES = [125, 250, 500, 1000, 2000, 4000, 8000, 16000, 18500];
const URL_ = '/api/media/r2/toene.wav';
const band = (hz: number) => EQ_BANDS.findIndex((b) => b.freq === hz);

/** 60 s Mono-WAV, 48 kHz: jeder Ton mit −34 dBFS (weit unter der Master-Stufe). */
function wav(): Buffer {
  const sr = 48_000, n = sr * 60, out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24); out.writeUInt32LE(sr * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  // Alle Töne sind Vielfache von 0,5 Hz: 2 s Periode genügt.
  const period = Float64Array.from({ length: sr * 2 }, (_, i) => TONES.reduce((s, hz, k) => s + 0.02 * Math.sin((2 * Math.PI * hz * i) / sr + k), 0));
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(period[i % period.length] * 32767), 44 + i * 2);
  return out;
}
const AUDIO = wav();

async function openWithTitle(page: Page): Promise<number[]> {
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
    const taps: AnalyserNode[] = [];
    (window as unknown as { __taps: AnalyserNode[] }).__taps = taps;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      const res = connect.apply(this, args);
      if (args[0] === this.context.destination && !(this.context instanceof OfflineAudioContext)) {
        const tap = this.context.createAnalyser();
        tap.fftSize = 32768; tap.smoothingTimeConstant = 0; tap.minDecibels = -180;
        connect.call(this, tap);
        taps.push(tap);
      }
      return res;
    } as typeof AudioNode.prototype.connect;
  });
  await page.route('**/api/media/r2/**', (r) => r.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'cross-origin-resource-policy': 'same-origin' }, body: AUDIO }));
  const row = { id: URL_, key: URL_, name: 'Messtöne', title: 'Messtöne', artist: 'Test', url: URL_, bpm: 120, category: 'Techno', genre: 'Techno' };
  await page.route('**/api/library*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, music: [row], musicTracks: [row], tracks: [row], samples: [], items: [row] }) }));
  await page.goto('/');
  await entryButton(page).click();
  await expect(rackRow(page, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 30_000 });
  const deck = page.getByTestId('deck-L');
  // Die Titelliste lädt erst beim Fokus.
  const pick = deck.getByLabel('Track laden auf Kanal 1', { exact: true });
  await pick.focus();
  await pick.selectOption(URL_, { timeout: 20_000 });
  await expect(deck.getByTitle('Beat Jump +16')).toBeEnabled({ timeout: 20_000 });
  await modeButton(page, 'eqMONK').click();
  await expect(rackRow(page, 'eq')).toHaveAttribute('data-plugin-owner', 'me');
  await expect(eq(page).getByLabel('Filtertyp des Bands')).toBeEnabled();
  await deck.getByTitle('PLAY/PAUSE (Deck)').click();
  await expect.poll(async () => (await levels(page))[3], { timeout: 15_000 }).toBeGreaterThan(-70);
  await settle(page);
  return levels(page);
}

const eq = (page: Page) => rackRow(page, 'eq');
/** Ausgangspegel je Ton (dB, relativ); −200 = kein laufender Ausgang. */
async function levels(page: Page): Promise<number[]> {
  return page.evaluate((tones) => {
    for (const tap of (window as unknown as { __taps: AnalyserNode[] }).__taps) {
      if (tap.context.state !== 'running') continue;
      const f = new Float32Array(tap.frequencyBinCount);
      tap.getFloatFrequencyData(f);
      const hz = tap.context.sampleRate / tap.fftSize;
      const out = tones.map((t) => {
        const c = Math.round(t / hz);
        let p = 0;
        for (let i = c - 3; i <= c + 3; i++) p += 10 ** (f[i] / 10);
        return p > 0 ? 10 * Math.log10(p) : -200;
      });
      if (out.some((v) => v > -120)) return out;
    }
    return tones.map(() => -200);
  }, TONES);
}
/** Messfenster 0,75 s plus EQ-Rampe. */
const settle = (page: Page) => page.waitForTimeout(1500);
async function change(page: Page, flat: number[]): Promise<Record<number, number>> {
  await settle(page);
  const now = await levels(page);
  return Object.fromEntries(TONES.map((t, i) => [t, now[i] - flat[i]]));
}
const sampleRate = (page: Page) => page.evaluate(() => (window as unknown as { __taps: AnalyserNode[] }).__taps.find((t) => t.context.state === 'running')!.context.sampleRate);
async function select(page: Page, hz: number): Promise<void> {
  await eq(page).getByRole('slider', { name: 'EQ-Gain' }).nth(band(hz)).focus();
}
async function setGain(page: Page, hz: number, db: number): Promise<void> {
  const fader = eq(page).getByRole('slider', { name: 'EQ-Gain' }).nth(band(hz));
  await fader.focus();
  await page.keyboard.press('0');
  for (let i = 0; i < Math.abs(db) * 2; i++) await page.keyboard.press(db > 0 ? 'ArrowUp' : 'ArrowDown');
  await expect(fader).toHaveAttribute('aria-valuenow', String(db));
}
const importCurve = (page: Page, curve: object) =>
  eq(page).locator('input[type=file][accept*="json"]').last().setInputFiles({ name: 'kurve.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(curve)) });

test.beforeEach(async () => { await resetSession(); });

test('C2: Filtertyp und Steilheit wirken am Ausgang', async ({ page }) => {
  const flat = await openWithTitle(page);
  await select(page, 1000);
  await eq(page).getByLabel('Filtertyp des Bands').selectOption('highpass');
  let d = await change(page, flat);
  // Butterworth 12 dB/Okt.: zwei Oktaven tiefer −24 dB, oben unverändert.
  expect(d[250]).toBeGreaterThan(-28); expect(d[250]).toBeLessThan(-20);
  expect(Math.abs(d[4000])).toBeLessThan(1);
  await eq(page).getByLabel('Steilheit').selectOption('48');
  d = await change(page, flat);
  expect(d[500], '48 dB/Okt.: eine Oktave tiefer').toBeLessThan(-40);
  expect(d[250]).toBeLessThan(-60);
  expect(Math.abs(d[4000])).toBeLessThan(1);

  await eq(page).getByLabel('Filtertyp des Bands').selectOption('lowpass');
  d = await change(page, flat);
  expect(d[2000]).toBeLessThan(-40); expect(Math.abs(d[250])).toBeLessThan(1);

  await eq(page).getByLabel('Filtertyp des Bands').selectOption('notch');
  d = await change(page, flat);
  expect(d[1000]).toBeLessThan(-30); expect(Math.abs(d[125])).toBeLessThan(1); expect(Math.abs(d[8000])).toBeLessThan(1);

  await eq(page).getByLabel('Filtertyp des Bands').selectOption('lowshelf');
  await setGain(page, 1000, 6);
  d = await change(page, flat);
  expect(d[125]).toBeGreaterThan(5); expect(d[125]).toBeLessThan(7); expect(Math.abs(d[8000])).toBeLessThan(1);

  await eq(page).getByRole('button', { name: 'FLAT' }).click();
  d = await change(page, flat);
  for (const t of TONES) expect(Math.abs(d[t]), `FLAT: ${t} Hz`).toBeLessThan(0.3);
});

test('C1: Δ lässt nur die Änderung durch den EQ hören, LVL gleicht B auf A an', async ({ page }) => {
  const flat = await openWithTitle(page);
  await eq(page).getByRole('radio', { name: 'B', exact: true }).or(eq(page).getByRole('button', { name: 'B', exact: true })).first().click();
  await setGain(page, 1000, 9);
  let d = await change(page, flat);
  expect(d[1000]).toBeGreaterThan(8.5); expect(d[1000]).toBeLessThan(9.5);

  const delta = eq(page).getByRole('button', { name: 'Δ', exact: true });
  await delta.click();
  d = await change(page, flat);
  // nass − trocken bei +9 dB: 2,82 − 1 = 1,82 → +5,2 dB; weit entfernt fast nichts.
  expect(d[1000]).toBeGreaterThan(4.7); expect(d[1000]).toBeLessThan(5.7);
  expect(d[125]).toBeLessThan(-15); expect(d[16000]).toBeLessThan(-15);
  await delta.click();
  d = await change(page, flat);
  expect(d[1000]).toBeGreaterThan(8.5); expect(Math.abs(d[125])).toBeLessThan(0.5);

  // Beide Seiten je einmal messen lassen (LUFS-S-Fenster 3 s), dann muss B leiser gezogen sein.
  const slot = (name: 'A' | 'B') => eq(page).getByRole('radio', { name, exact: true }).or(eq(page).getByRole('button', { name, exact: true })).first().click();
  const lvl = eq(page).getByRole('button', { name: /^LVL/ });
  await slot('A');
  await lvl.click();
  await page.waitForTimeout(5000);
  await slot('B');
  await page.waitForTimeout(5000);
  await expect(lvl).toHaveText(/^LVL -\d/);
  const shown = Number((await lvl.innerText()).replace('LVL', '').trim());
  d = await change(page, flat);
  expect(shown).toBeLessThan(-0.5); expect(shown).toBeGreaterThan(-9);
  expect(Math.abs(d[125] - shown), `Anzeige ${shown} dB, gemessen ${d[125].toFixed(1)} dB`).toBeLessThan(0.7);
  await lvl.click();
  d = await change(page, flat);
  expect(Math.abs(d[125]), 'LVL aus: wieder der gespeicherte Stand').toBeLessThan(0.5);
});

test('C6: fremde Kurve startet abgesenkt und erreicht erst nach „bestätigen“ ihren Pegel', async ({ page }) => {
  const flat = await openWithTitle(page);
  const curve = { gains: EQ_BANDS.map((b) => (b.freq === 1000 ? 12 : 0)) };
  const safe = eqForeignLoad(curve)!.safeStartDb;
  expect(safe).toBeLessThan(-5);
  await importCurve(page, curve);
  const hint = eq(page).getByRole('alert');
  await expect(hint).toContainText(`Sicherheitsstart: ${safe.toFixed(1)} dB, bitte bestätigen`);
  let d = await change(page, flat);
  expect(Math.abs(d[125] - safe)).toBeLessThan(0.7);
  expect(Math.abs(d[1000] - (12 + safe))).toBeLessThan(0.7);
  await hint.getByRole('button', { name: 'bestätigen' }).click();
  await expect(hint).toHaveCount(0);
  d = await change(page, flat);
  expect(Math.abs(d[125])).toBeLessThan(0.5);
  expect(Math.abs(d[1000] - 12)).toBeLessThan(0.7);

  // Harmlose Kurve: kein Hinweis, keine Absenkung.
  await importCurve(page, { gains: EQ_BANDS.map((b) => (b.freq === 1000 ? 3 : 0)) });
  d = await change(page, flat);
  await expect(hint).toHaveCount(0);
  expect(Math.abs(d[1000] - 3)).toBeLessThan(0.7);
});

test('C4: RBJ und Analog-genau klingen nahe der Bandgrenze verschieden, wie die Kurve es zeigt', async ({ page }) => {
  const flat = await openWithTitle(page);
  await setGain(page, 16000, 12);
  const sr = await sampleRate(page);
  const gains = EQ_BANDS.map((b) => (b.freq === 16000 ? 12 : 0)), qs = EQ_BANDS.map((b) => b.q);
  const measured: Record<string, number> = {};
  for (const [label, design] of [['Analog-genau', 'matched'], ['RBJ', 'rbj']] as const) {
    await eq(page).getByRole('radio', { name: label }).or(eq(page).getByRole('button', { name: label })).first().click();
    const d = await change(page, flat);
    const want = eqTerminalCurveDb(gains, qs, 0, TONES, sr, { types: EQ_BANDS.map((b) => b.type), slopes: EQ_BANDS.map(() => 12), channels: EQ_BANDS.map(() => 'stereo'), design } as never);
    TONES.forEach((t, i) => expect(Math.abs(d[t] - want[i]), `${label} ${t} Hz: gemessen ${d[t].toFixed(1)}, Kurve ${want[i].toFixed(1)} dB`).toBeLessThan(0.8));
    measured[design] = d[8000];
  }
  expect(Math.abs(measured.matched - measured.rbj), 'hörbarer Unterschied bei 8 kHz').toBeGreaterThan(0.5);
});

test('effectMONK und dspMONK: die Regler im Rack ändern den Ton, Aus ist wieder der trockene Stand', async ({ page }) => {
  const flat = await openWithTitle(page);
  const knob = async (name: string | RegExp, percent: number) => {
    const k = page.getByRole('slider', { name }).first();
    await k.focus();
    for (let i = 0; i < 120 && Number(await k.getAttribute('aria-valuenow')) !== percent; i++) {
      await page.keyboard.press(Number(await k.getAttribute('aria-valuenow')) < percent ? 'ArrowUp' : 'ArrowDown');
    }
    await expect(k).toHaveAttribute('aria-valuenow', String(percent));
  };
  const dry = async (why: string) => {
    const d = await change(page, flat);
    for (const t of TONES) expect(Math.abs(d[t]), `${why}: ${t} Hz`).toBeLessThan(0.3);
  };
  await modeButton(page, 'effectMONK').click();
  await expect(rackRow(page, 'effect')).toHaveAttribute('data-plugin-owner', 'me');
  await knob('Effekt-Send Kanal 1', 100);
  await knob(/^Macro 2/, 100);
  await dry('Wet 0 lässt den Ton unverändert');
  await page.getByRole('button', { name: 'Effekt-Charakter Wash' }).click();
  let d = await change(page, flat);
  expect(Math.max(...TONES.map((t) => Math.abs(d[t]))), 'Wash ist am Ausgang zu hören').toBeGreaterThan(1);
  await switchPluginOff(page, 'effect', 'effectMONK');
  await page.waitForTimeout(1500);
  await dry('effectMONK aus');

  await modeButton(page, 'dspMONK').click();
  await expect(rackRow(page, 'dsp')).toHaveAttribute('data-plugin-owner', 'me');
  await rackRow(page, 'dsp').getByRole('button', { name: 'Quellen', exact: true }).click();
  await page.getByRole('button', { name: 'Filter ein/aus' }).click();
  await knob('Eckfrequenz des Tiefpasses', 50); // Mitte der Log-Skala: 632 Hz
  d = await change(page, flat);
  expect(d[8000] - d[125], 'Tiefpass senkt die Höhen').toBeLessThan(-6);
  await switchPluginOff(page, 'dsp', 'dspMONK');
  await dry('dspMONK aus');
});

test('masterMONK: der 15-Band-EQ hat Vorrang vor eqMONK, dspMONK filtert dazu', async ({ page }) => {
  const flat = await openWithTitle(page);
  await setGain(page, 1000, 12);
  let d = await change(page, flat);
  expect(d[1000]).toBeGreaterThan(11);
  await modeButton(page, 'masterMONK').click();
  const master = rackRow(page, 'master');
  await expect(master).toHaveAttribute('data-plugin-owner', 'me');
  d = await change(page, flat);
  expect(d[1000], 'EQ von masterMONK noch aus: eqMONK wirkt weiter').toBeGreaterThan(11);
  await master.getByRole('button', { name: '15-Band-EQ ein/aus' }).click();
  await expect(page.getByTestId('eq-overridden')).toBeVisible();
  d = await change(page, flat);
  expect(Math.abs(d[1000]), 'eqMONK ist umgangen').toBeLessThan(0.3);
  const fader = master.getByRole('slider', { name: '4000 Hz' }).or(master.getByRole('slider', { name: '4k Hz' }));
  await fader.focus();
  for (let i = 0; i < 200 && !(await master.getByRole('slider', { name: 'Band-Gain' }).getAttribute('aria-valuetext'))?.startsWith('+12'); i++) await page.keyboard.press('ArrowUp');
  d = await change(page, flat);
  expect(d[4000]).toBeGreaterThan(10); expect(Math.abs(d[500])).toBeLessThan(1);
  await master.getByRole('button', { name: '15-Band-EQ ein/aus' }).click();
  d = await change(page, flat);
  expect(d[1000], 'aus: eqMONK wirkt wieder').toBeGreaterThan(11); expect(d[4000]).toBeLessThan(3);

  await modeButton(page, 'dspMONK').click();
  const dsp = rackRow(page, 'dsp');
  await expect(dsp).toHaveAttribute('data-plugin-owner', 'me');
  await dsp.getByRole('button', { name: '+ Filter' }).click();
  await dsp.getByLabel('Filter 1: Typ').selectOption('notch');
  d = await change(page, flat);
  expect(d[1000], 'Notch von dspMONK im Main').toBeLessThan(-20);
});

test('dspMONK: der Lautsprecher-Ausgang läuft am PA-Gerät', async ({ page, context }) => {
  await openWithTitle(page);
  await modeButton(page, 'dspMONK').click();
  const dsp = rackRow(page, 'dsp');
  await expect(dsp).toHaveAttribute('data-plugin-owner', 'me');
  await dsp.getByRole('button', { name: 'Lautsprecher-Ausgang', exact: true }).click();
  await dsp.getByLabel('Aufbau laden').selectOption('sub');
  await dsp.getByRole('button', { name: 'Lautsprecher-Ausgang ein/aus' }).click();
  const pa = await context.newPage();
  await pa.goto('/master-out');
  await pa.getByRole('button', { name: 'Main-Ausgabe aktivieren' }).click({ timeout: 20_000 });
  await expect(pa.getByTestId('speaker-status')).toContainText('3 Kanäle', { timeout: 20_000 });
  await expect(pa.getByText('Backend-Main aktiv')).toBeVisible({ timeout: 20_000 });
  await expect(pa.getByText(/gestört|geladen/)).toHaveCount(0);
  await expect(dsp.getByTestId('speaker-device')).toContainText(/PA-Gerät: \d+ Ausgänge/);
});
