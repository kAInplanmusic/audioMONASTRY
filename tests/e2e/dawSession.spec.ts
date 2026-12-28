import { test, expect, type Page } from '@playwright/test';
import { resetSession } from './helpers/studioAuth';
import { entryButton, rackRow, switchPluginOn } from './helpers/studioNav';

/**
 * Abnahme DAW-Grundfunktionen im Browser (TODO 2.6 I2, I4, K1): Transportposition,
 * VOICE→MIDI auf der Vorzähler-Eins und Render-Last laufen gegen den echten
 * AudioWorklet. Das Mikrofon ist ein Oszillator (A3, eine Sekunde später C4).
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter');
test.use({ viewport: { width: 1920, height: 1080 }, launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(120_000);

interface Engine { getBpm(): number; setPattern(track: string, steps: boolean[]): void; play(): Promise<void>; stop(): void; getTransportSeconds(): number; getTransportPosition(): { sixteenth: number } | null }
const engine = <T,>(page: Page, fn: (e: Engine) => T | Promise<T>): Promise<T> =>
  page.evaluate(`(${fn.toString()})(window.__audioMonastry.audioEngine)`) as Promise<T>;

interface Mic { __mic: { stopped: boolean; midi: number[] | null } }

/** Note-Ons einer SMF aus `buildSmf` (kein Running Status, nur Kanal- und Meta-Ereignisse). */
function noteOns(d: number[]): number[] {
  const out: number[] = [];
  let i = 14;
  while (i < d.length) {
    const end = i + 8 + ((d[i + 4] << 24) | (d[i + 5] << 16) | (d[i + 6] << 8) | d[i + 7]);
    i += 8;
    while (i < end) {
      while (d[i] & 0x80) i++; // Delta-Zeit
      i++;
      if (d[i] === 0xff) { i += 3 + d[i + 2]; continue; }
      if ((d[i] & 0xf0) === 0x90 && d[i + 2] > 0) out.push(d[i + 1]);
      i += 3;
    }
  }
  return out;
}

async function openStudio(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Mic;
    w.__mic = { stopped: false, midi: null };
    // Fertige MIDI-Datei mitlesen.
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (o: Blob | MediaSource) => {
      if (o instanceof Blob && o.type === 'audio/midi') {
        void o.arrayBuffer().then((b) => { w.__mic.midi = [...new Uint8Array(b)]; });
      }
      return create(o);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const osc = new OscillatorNode(ctx, { type: 'triangle', frequency: 220 });
      const out = ctx.createMediaStreamDestination();
      osc.connect(new GainNode(ctx, { gain: 0.3 })).connect(out);
      osc.start();
      setInterval(() => { osc.frequency.value = osc.frequency.value === 220 ? 261.63 : 220; }, 1000);
      const track = out.stream.getTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => { w.__mic.stopped = true; stop(); };
      return out.stream;
    };
  });
  await page.goto('/');
  await entryButton(page).click();
  await expect(rackRow(page, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 30_000 });
}

test.beforeEach(async () => { await resetSession(); });

test('I4: Transportzeit zählt ab Takt 1 und steht nach STOP auf null', async ({ page }) => {
  await openStudio(page);
  await page.waitForTimeout(1500); // Audiokontext läuft schon, der Transport nicht.
  expect(await engine(page, (e) => e.getTransportSeconds())).toBe(0);
  await engine(page, (e) => e.play());
  await expect.poll(() => engine(page, (e) => e.getTransportSeconds()), { timeout: 15_000 }).toBeGreaterThan(1);
  const [sec, pos, bpm] = await engine(page, (e) => [e.getTransportSeconds(), e.getTransportPosition()!.sixteenth, e.getBpm()]);
  expect(sec).toBeLessThan(3);
  expect(pos).toBeCloseTo((sec * bpm) / 15, 1);
  await engine(page, (e) => e.stop());
  expect(await engine(page, (e) => e.getTransportSeconds())).toBe(0);
});

test('I2: VOICE→MIDI nimmt ab der Vorzähler-Eins auf und gibt das Mikrofon frei', async ({ page }) => {
  await openStudio(page);
  await switchPluginOn(page, 'voice', 'voiceMONK');
  await engine(page, (e) => e.play());
  const voice = rackRow(page, 'voice');
  await voice.getByRole('button', { name: '1 TAKT' }).click();
  await voice.getByRole('button', { name: 'VOICE→MIDI' }).click();
  await expect(voice.getByTestId('count-in-display')).toBeVisible();
  await expect(voice.getByTestId('count-in-display')).toBeHidden({ timeout: 15_000 });
  await page.waitForTimeout(3200);
  await voice.getByRole('button', { name: 'STOP REC' }).click();
  await expect(voice.getByText(/^\d Noten in der Bibliothek$/)).toBeVisible();
  const mic = await page.evaluate(() => (window as unknown as Mic).__mic);
  expect(mic.stopped).toBe(true);
  // Das Mikrofon wechselt jede Sekunde zwischen A3 und C4: gut drei Sekunden = vier oder fünf Töne.
  const notes = noteOns(mic.midi!);
  expect(notes.length).toBeGreaterThanOrEqual(4);
  expect(notes.length).toBeLessThanOrEqual(5);
  const other = notes[0] === 57 ? 60 : 57;
  expect(notes).toEqual(notes.map((_, i) => (i % 2 ? other : 57 + 60 - other)));
});

test('K1: perforMONK zeigt eine gemessene Render-Last', async ({ page }) => {
  await openStudio(page);
  await engine(page, (e) => e.play());
  const kpi = page.getByText('Render-Last', { exact: true }).locator('..');
  await expect(kpi).toContainText(/\d+ (%|Aussetzer|verspätete Quanten)/, { timeout: 15_000 });
  test.info().annotations.push({ type: 'Render-Last', description: (await kpi.innerText()).replace('\n', ' ') });
});

test('J2/J5: Punch-Takes zeigen ihre Wellenform, ein später einsetzender Kanal ist im Stem-Paket', async ({ page }) => {
  await openStudio(page);
  await switchPluginOn(page, 'record', 'recordMONK');
  // Muster schreibt nur der Halter von drumsamplerMONK; sonst setzt der Server sie zurück.
  await switchPluginOn(page, 'drumsampler', 'drumsamplerMONK');
  await engine(page, (e) => { for (let i = 1; i <= 8; i++) e.setPattern(`channel${i}`, Array.from({ length: 16 }, (_, k) => (i === 1 && k % 4 === 0) || (i === 5 && k % 4 === 2))); });
  await engine(page, (e) => e.play());
  const rec = rackRow(page, 'record');

  await rec.getByRole('button', { name: 'Stem-Aufnahme starten' }).click();
  await page.waitForTimeout(3000);
  // Kanal 5 ist bisher still: seine Quelle kommt erst jetzt aufs Pult.
  await switchPluginOn(page, 'instru', 'instruMONK');
  await page.waitForTimeout(4000);
  await rec.getByRole('button', { name: 'Stem-Aufnahme stoppen' }).click();
  await expect(rec.getByText(/^2 Stems · /)).toBeVisible();
  const names: string[] = [];
  page.on('download', (d) => names.push(d.suggestedFilename()));
  await rec.getByRole('button', { name: 'Stems exportieren' }).click();
  await expect.poll(() => names.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(4);
  expect(names.filter((n) => n.endsWith('.wav')).map((n) => /Kanal[ _-]*(\d)/.exec(n)?.[1])).toEqual(['3', '5']); // Kick gehört zum Bus von drumsamplerMONK
  expect(names.some((n) => n.endsWith('.mid'))).toBe(true);

  // Zwei Takes über Takt 3–4, je aus einem eigenen Lauf; der Stopp kommt am Punch-out von selbst.
  await rec.getByLabel('Punch-out Takt').fill('5');
  await rec.getByLabel('Punch-in Takt').fill('3');
  await rec.getByLabel('Punch-in/Punch-out aktiv').check();
  for (const count of [1, 2]) {
    await engine(page, (e) => e.stop());
    await engine(page, (e) => e.play());
    await expect.poll(() => engine(page, (e) => e.getTransportSeconds())).toBeGreaterThan(0.1);
    await rec.getByRole('button', { name: 'Aufnahme starten', exact: true }).click();
    await expect(rec.locator('.am-lanewv svg')).toHaveCount(count, { timeout: 30_000 });
  }
  const lane = rec.getByRole('group', { name: 'Lane Takt 3–4' });
  await lane.getByRole('button', { name: 'Take 2 für Takt 3' }).click();
  await expect(lane.getByRole('button', { name: 'Take 2 für Takt 3' })).toHaveAttribute('aria-pressed', 'true');
  await expect(lane.getByRole('button', { name: 'Take 1 für Takt 3' })).toHaveAttribute('aria-pressed', 'false');
  await rec.screenshot({ path: test.info().outputPath('lanes.png') });
});
