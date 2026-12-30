import { test, expect, type Page } from '@playwright/test';
import { resetSession } from './helpers/studioAuth';
import { entryButton, rackRow, switchPluginOff, switchPluginOn } from './helpers/studioNav';

/**
 * syntisamplerMONK im Browser: jeder Klangerzeuger (Schicht-Synth, DX7, Granular,
 * Sampler) kommt am echten Tonausgang an. Gemessen wird am Ausgang des
 * AudioContext, nicht an einer Nachricht oder Anzeige.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter');
test.use({ viewport: { width: 1920, height: 1080 }, launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(150_000);

const SOUND = '/api/media/r2/slices.wav';
/** 2 s Mono-WAV: vier Anschläge zu je 0,5 s mit 300, 500, 700 und 900 Hz. */
function wav(): Buffer {
  const sr = 48_000, n = sr * 2, out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24); out.writeUInt32LE(sr * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const hz = 300 + 200 * Math.floor(i / 24_000), t = (i % 24_000) / 24_000;
    out.writeInt16LE(Math.round(0.6 * Math.exp(-3 * t) * 32767 * Math.sin((2 * Math.PI * hz * i) / sr)), 44 + i * 2);
  }
  return out;
}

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
        tap.fftSize = 8192; tap.smoothingTimeConstant = 0;
        connect.call(this, tap);
        taps.push(tap);
      }
      return res;
    } as typeof AudioNode.prototype.connect;
  });
  await page.route('**/api/media/r2/**', (r) => r.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'cross-origin-resource-policy': 'same-origin' }, body: wav() }));
  const rows = [{ id: SOUND, key: SOUND, name: 'Vier Töne', title: 'Vier Töne', artist: 'Test', url: SOUND, bpm: 120, category: 'Techno', genre: 'Techno' }];
  await page.route('**/api/library*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, music: rows, musicTracks: rows, tracks: rows, samples: [], items: rows }) }));
  await page.goto('/');
  await entryButton(page).click();
  await expect(rackRow(page, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 30_000 });
  await switchPluginOn(page, 'syntisampler', 'syntisamplerMONK');
  // Was der DJ selbst einschaltet, ist gleich im Main – ohne einen Pultkanal zu belegen.
  await expect(page.getByRole('button', { name: 'syntisamplerMONK aus dem Main nehmen', exact: true })).toBeVisible();
}

/** Pegel (RMS) und stärkste Frequenz am Ausgang. */
const heard = (page: Page): Promise<{ rms: number; hz: number }> => page.evaluate(() => {
  let best = { rms: 0, hz: 0 };
  for (const tap of (window as unknown as { __taps: AnalyserNode[] }).__taps) {
    if (tap.context.state !== 'running') continue;
    const x = new Float32Array(tap.fftSize), f = new Float32Array(tap.frequencyBinCount);
    tap.getFloatTimeDomainData(x); tap.getFloatFrequencyData(f);
    const rms = Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
    let k = 4;
    for (let i = 5; i < f.length; i++) if (f[i] > f[k]) k = i;
    if (rms > best.rms) best = { rms, hz: (k * tap.context.sampleRate) / tap.fftSize };
  }
  return best;
});
const silent = (page: Page, why: string) => expect.poll(async () => (await heard(page)).rms, { timeout: 15_000, message: why }).toBeLessThan(1e-4);
const loud = (page: Page, why: string) => expect.poll(async () => (await heard(page)).rms, { timeout: 15_000, message: why }).toBeGreaterThan(3e-3);

const rack = (page: Page) => rackRow(page, 'syntisampler');
/** Taste halten, messen, loslassen. */
async function hold(page: Page, name: string, why: string): Promise<{ rms: number; hz: number }> {
  const key = rack(page).getByRole('button', { name, exact: true });
  await key.scrollIntoViewIfNeeded();
  await key.hover();
  await page.mouse.down();
  await loud(page, why);
  await page.waitForTimeout(350);
  const result = await heard(page);
  await page.mouse.up();
  return result;
}

test.beforeEach(async () => { await resetSession(); });

test('Schicht-Synth, DX7 und Granular klingen am Ausgang und enden mit dem Loslassen', async ({ page }) => {
  await openStudio(page);
  const ui = rack(page);
  await silent(page, 'vor der ersten Note ist es still');

  const synth = await hold(page, 'Note A3', 'Schicht-Synth');
  expect(synth.rms).toBeGreaterThan(3e-3);
  await silent(page, 'Schicht-Synth endet');

  const source = ui.getByRole('group', { name: 'Klangquelle' });
  for (const [name, why] of [['DX7', 'DX7'], ['GRANULAR', 'Granular']] as const) {
    await source.getByRole('button', { name, exact: true }).click();
    const tone = await hold(page, 'Note A3', why);
    console.log(`[e2e] ${why}: ${(20 * Math.log10(tone.rms)).toFixed(1)} dBFS, stärkster Ton ${tone.hz.toFixed(0)} Hz`);
    await silent(page, `${why} endet`);
  }

  // Analoger Sinus ohne Filter und Oktavlage, nur diese Schicht: die Tonhöhe stimmt am Ausgang.
  await source.getByRole('button', { name: 'ANALOG', exact: true }).click();
  await ui.getByLabel('Wellenform').selectOption({ label: 'SINUS' });
  await ui.getByLabel('Filterart').selectOption({ label: 'AUS' });
  await ui.getByRole('slider', { name: /^Oktavlage/ }).dblclick();
  const layers = ui.getByRole('group', { name: 'Schicht wählen' }).getByRole('button');
  while (await layers.count() > 1) {
    await layers.last().click();
    await ui.getByTitle(/^Schicht \d entfernen$/).click();
  }
  expect(Math.abs((await hold(page, 'Note A3', 'Sinus')).hz - 220)).toBeLessThan(8);
  await silent(page, 'Sinus endet');

  // Aus = still, auch mit laufendem Muster.
  await switchPluginOff(page, 'syntisampler', 'syntisamplerMONK');
  await silent(page, 'Plugin aus');
});

test('Sampler: Slices liegen auf Pads und spielen ihren Teil; LOOP hält, Muster läuft mit Main', async ({ page }) => {
  await openStudio(page);
  const ui = rack(page);
  await ui.getByRole('tab', { name: 'SAMPLE' }).click();
  await ui.getByRole('button', { name: /^Pad 1:/ }).click();
  await ui.getByLabel('Klang auf Pad laden').selectOption(SOUND);
  await expect(ui.getByText('lädt …')).toHaveCount(0, { timeout: 20_000 });
  await ui.getByLabel('Slice-Art').selectOption('auto');
  await ui.getByRole('button', { name: 'SLICE', exact: true }).click();
  await expect(ui.getByRole('button', { name: /^Pad 4: .*Vier Töne · 4/ })).toBeVisible({ timeout: 15_000 });

  for (const [pad, hz] of [[3, 700], [2, 500]] as const) {
    await ui.getByRole('button', { name: new RegExp(`^Pad ${pad}:`) }).click();
    await ui.getByRole('button', { name: 'LOOP', exact: true }).click();
    // Die Schleife (0,5 s) läuft weiter, solange sie an ist.
    await ui.getByRole('button', { name: new RegExp(`^Pad ${pad}:`) }).click();
    await page.waitForTimeout(1500);
    let tone = await heard(page);
    if (tone.rms < 3e-3) { await ui.getByRole('button', { name: new RegExp(`^Pad ${pad}:`) }).click(); await page.waitForTimeout(1500); tone = await heard(page); }
    expect(tone.rms, `Pad ${pad} läuft als Schleife`).toBeGreaterThan(3e-3);
    expect(Math.abs(tone.hz - hz), `Pad ${pad} spielt seinen Slice (${tone.hz.toFixed(0)} Hz)`).toBeLessThan(12);
    await ui.getByRole('button', { name: 'LOOP', exact: true }).click();
    await silent(page, 'LOOP aus beendet die Schleife');
  }

  // Muster: Pad 4 auf Schritt 1 und 9; Main starten.
  await ui.getByRole('button', { name: /^Pad 4:/ }).click();
  await silent(page, 'Vorhören ist ausgeklungen');
  for (const step of [1, 9]) await ui.getByRole('button', { name: `Pad 4 Step ${step}`, exact: true, pressed: false }).click();
  await page.evaluate(() => (window as unknown as { __audioMonastry: { audioEngine: { play: () => Promise<void> } } }).__audioMonastry.audioEngine.play());
  await expect.poll(async () => { const t = await heard(page); return t.rms > 3e-3 ? Math.round(t.hz / 100) * 100 : 0; }, { timeout: 15_000 }).toBe(900);
  await expect(ui.locator('[data-live-value="step"]')).toContainText('STEP');
  await page.evaluate(() => (window as unknown as { __audioMonastry: { audioEngine: { stop: () => void } } }).__audioMonastry.audioEngine.stop());
  await silent(page, 'Main gestoppt');
});
