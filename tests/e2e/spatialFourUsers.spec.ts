import { test, expect, type Page } from '@playwright/test';
import { collectErrors, entryButton, rackRow, switchPluginOff, switchPluginOn } from './helpers/studioNav';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import type { SpatialMeterBridge as Bridge } from '../../src/core/spatial/v2/meterBridge';

/**
 * spatialMONK im echten Chromium: vier Nutzer sehen denselben Raum, nur der Halter
 * ändert ihn, und jeder hört seinen eigenen 32-Kanal-Kopfhörer-Monitor ohne Aussetzer.
 * Die Messwerte kommen aus dem Post-Router-Ring des Worklets (nicht aus der Anzeige).
 * Der Nightly misst mit `E2E_BUILT=1` die gebaute App: vier Entwicklungsfassungen lasten die vier Kerne allein aus.
 */
test.use({ actionTimeout: 15_000 });
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Mehrkontext-Session');

interface Probe { seen: number; frames: number; underruns: number; active: number; maxLatencyMs: number; clock: number; wall: number; channels: number; rate: number }
interface Engine { connectV2LiveOutput(): Promise<boolean>; applyLatencyProfile(hint: string, rate: number): void; restartAudioContext(): Promise<boolean>; v2LiveSink: { getAudioContext(): AudioContext | null; playOneShot(c: string, id: string, d: () => Float32Array, rate: number, v: number): boolean } }

async function openStudio(page: Page): Promise<void> {
  await page.goto('/');
  await entryButton(page).click();
  await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 25_000 });
}
const satellites = (page: Page) => rackRow(page, 'spatial').getByRole('combobox', { name: 'Satelliten' });
const label = (page: Page) => page.getByTestId('spatial-auto-monitor');
async function openRoomTab(page: Page): Promise<void> {
  await rackRow(page, 'spatial').getByRole('tab', { name: 'Raum' }).click();
  await rackRow(page, 'spatial').getByRole('button', { name: /Raum & LS Setup/i }).click();
}

/** Der Monitor startet mit dem ersten Ton; der Tonweg wird genau wie beim ersten Klang geöffnet. */
async function openAudio(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => (window as unknown as { __audioMonastry: { audioEngine: Engine } }).__audioMonastry.audioEngine.connectV2LiveOutput()), { timeout: 15_000 }).toBe(true);
}

/** Eigene Quelle: ihr Halter hört sie immer durch seinen Raum-Monitor. */
type Source = { id: string; name: string; channel: string; label: string };
const DROP: Source = { id: 'drop', name: 'dropMONK', channel: 'channel1', label: 'Kanal Drops' };
const SOURCES: Source[] = [DROP,
  { id: 'song', name: 'songMONK', channel: 'channel2', label: 'Kanal Song' },
  { id: 'drumsampler', name: 'drumsamplerMONK', channel: 'channel3', label: 'Kanal Drums' },
  { id: 'syntisampler', name: 'syntisamplerMONK', channel: 'channel4', label: 'Kanal Synth' }];

/** Rauschen auf der eigenen Quelle und `seconds` lang den Messring lesen. */
function measure(page: Page, seconds: number, source = DROP): Promise<Probe> {
  return page.evaluate(async ([duration, channel]) => {
    const { audioEngine: engine, spatialMeterBridge } = (window as unknown as { __audioMonastry: { audioEngine: Engine; spatialMeterBridge: Bridge } }).__audioMonastry;
    const sink = engine.v2LiveSink;
    const ctx = sink.getAudioContext();
    if (!ctx) throw new Error('Kein AudioContext');
    sink.playOneShot(channel, 'e2e-noise', () => new Float32Array(ctx.sampleRate * (duration + 3)).map(() => (Math.random() - 0.5) * 0.4), ctx.sampleRate, 1);
    await new Promise((r) => setTimeout(r, 1000));
    const seen = new Set<number>();
    const p = { seen: 0, frames: 0, underruns: 0, active: 0, maxLatencyMs: 0, clock: ctx.currentTime, wall: performance.now(), channels: 0, rate: ctx.sampleRate };
    const stop = spatialMeterBridge.subscribe((f) => {
      if (!f) return;
      p.frames++; p.underruns += f.underruns ?? 0; p.channels = f.channels.length;
      f.channels.forEach((c, i) => { if (c.peak > 0.02) seen.add(i); });
      p.active = Math.max(p.active, f.channels.filter((c) => c.active).length);
      p.maxLatencyMs = Math.max(p.maxLatencyMs, f.latencyMs ?? 0);
    });
    await new Promise((r) => setTimeout(r, duration * 1000));
    stop(); p.seen = seen.size;
    p.clock = ctx.currentTime - p.clock; p.wall = (performance.now() - p.wall) / 1000;
    return p;
  }, [seconds, source.channel] as const);
}

/** Die Audio-Uhr hält mit der Wanduhr Schritt und höchstens 1 % der Blöcke fehlen. */
function expectRealtime(p: Probe): void {
  expect(p.frames).toBeGreaterThan(20);
  expect(p.clock / p.wall).toBeGreaterThan(0.98);
  expect(p.underruns).toBeLessThanOrEqual(p.clock * p.rate / 128 * 0.01);
}

test('vier Nutzer: ein Raum, ein Halter, vier eigene 32-Kanal-Monitore', async ({ browser }) => {
  test.setTimeout(180_000);
  await resetSession();
  const contexts = await Promise.all([0, 1, 2, 3].map(() => newStudioContext(browser)));
  try {
    const pages = await Promise.all(contexts.map((c) => c.newPage()));
    const errors = pages.map(collectErrors);
    for (const page of pages) await openStudio(page);
    const [holder, second] = pages;

    await switchPluginOn(holder, 'spatial', 'spatialMONK');
    // Jeder hält ein eigenes Quell-Plugin; alle vier Quellen stehen im Raum.
    for (const [i, src] of SOURCES.entries()) {
      await switchPluginOn(pages[i], src.id, src.name);
      await rackRow(holder, 'spatial').getByRole('button', { name: src.label, exact: true }).click();
      const enable = rackRow(holder, 'spatial').getByRole('button', { name: /im Raum aktiv$/ });
      if ((await enable.getAttribute('aria-pressed')) !== 'true') await enable.click();
    }
    await openRoomTab(holder);
    await satellites(holder).selectOption('32');

    await Promise.all(pages.map(openAudio));

    // Alle vier hören den eigenen Binaural-Monitor mit demselben Plan.
    for (const page of pages) await expect(label(page)).toContainText('32', { timeout: 20_000 });

    // Fremde können nichts ändern; der Raum bleibt beim Halter.
    await expect(rackRow(second, 'spatial')).toHaveAttribute('data-plugin-owner', 'other');
    for (const page of pages.slice(1)) {
      await expect(rackRow(page, 'spatial').getByRole('button', { name: 'spatialMONK An', exact: true })).toBeDisabled();
    }

    for (const page of pages) await page.getByLabel('Kopfhörer 3D (Binaural)').check();
    await holder.getByLabel('Raumanteil im Kopfhörer').fill('1');
    // Eine Kreisbahn des Halters läuft bei jedem mit dessen eigener Quelle durch die Lautsprecher.
    // Gemessen wird immer an allen vier zugleich: jeder rechnet seinen Monitor, keiner setzt aus.
    const tab = (name: string) => rackRow(holder, 'spatial').getByRole('tab', { name }).click();
    const demo = (name: RegExp) => rackRow(holder, 'spatial').getByTestId('spatial-demo').getByRole('button', { name }).first().click();
    for (const [mover, src] of SOURCES.entries()) {
      // Eine laufende Bahn sperrt die Quellenwahl: erst beenden, dann die nächste Quelle.
      if (mover) await demo(/^Alles aus$/i);
      await tab('Objekte');
      await rackRow(holder, 'spatial').getByRole('button', { name: src.label, exact: true }).click();
      await tab('Demo');
      await demo(/^Kreis/i);
      const probes = await Promise.all(pages.map((p, i) => measure(p, 8, SOURCES[i])));
      console.log(JSON.stringify(probes));
      for (const p of probes) {
        expect(p.channels).toBe(32);
        expect(p.active).toBeGreaterThan(0);
        expectRealtime(p);
      }
      expect(probes[mover].seen, src.name).toBeGreaterThanOrEqual(16);
    }

    // Satellitenzahl wechseln: alle folgen.
    await openRoomTab(holder);
    await satellites(holder).selectOption('16');
    for (const page of pages) await expect(label(page)).toContainText('16', { timeout: 20_000 });

    // Übergabe: der Nächste bekommt genau diesen Raum und darf ihn ändern.
    await switchPluginOff(holder, 'spatial', 'spatialMONK');
    await expect(rackRow(second, 'spatial')).toHaveAttribute('data-plugin-owner', 'none', { timeout: 15_000 });
    await switchPluginOn(second, 'spatial', 'spatialMONK');
    await openRoomTab(second);
    await expect(satellites(second)).toHaveValue('16', { timeout: 15_000 });
    await satellites(second).selectOption('24');
    for (const page of pages) await expect(label(page)).toContainText('24', { timeout: 20_000 });

    expect(errors.flatMap((e) => e.pageErrors)).toEqual([]);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

for (const rate of [48_000, 96_000]) {
  test(`${rate / 1000} kHz: 12 bis 32 Lautsprecher mit Kopfhörer-3D und Raum laufen in Echtzeit`, async ({ browser }) => {
    test.setTimeout(120_000);
    await resetSession();
    const context = await newStudioContext(browser);
    try {
      const page = await context.newPage();
      const errors = collectErrors(page);
      await openStudio(page);
      await switchPluginOn(page, 'spatial', 'spatialMONK');
      await rackRow(page, 'spatial').getByRole('button', { name: /im Raum aktiv$/ }).click();
      await switchPluginOn(page, 'drop', 'dropMONK');
      await openRoomTab(page);
      await openAudio(page);
      await page.evaluate(async (r) => {
        const engine = (window as unknown as { __audioMonastry: { audioEngine: Engine } }).__audioMonastry.audioEngine;
        engine.applyLatencyProfile('interactive', r);
        await engine.restartAudioContext();
        await engine.connectV2LiveOutput();
      }, rate);
      await page.getByLabel('Kopfhörer 3D (Binaural)').check();
      await page.getByLabel('Raumanteil im Kopfhörer').fill('1');
      for (const count of [12, 16, 24, 32]) {
        await satellites(page).selectOption(String(count));
        await expect(label(page)).toContainText(String(count), { timeout: 20_000 });
        const p = await measure(page, 4);
        console.log(JSON.stringify(p));
        expect(p).toMatchObject({ channels: count, rate });
        expect(p.active).toBeGreaterThan(0);
        expectRealtime(p);
      }
      expect(errors.pageErrors).toEqual([]);
    } finally { await context.close(); }
  });
}

test('Lebenszyklus: Neuladen, Abriss, Aus und Handygröße lassen keinen Rest zurück', async ({ browser }) => {
  test.setTimeout(120_000);
  await resetSession();
  const [holderCtx, otherCtx] = await Promise.all([newStudioContext(browser), newStudioContext(browser)]);
  try {
    const holder = await holderCtx.newPage(), other = await otherCtx.newPage();
    const errors = [collectErrors(holder), collectErrors(other)];
    await openStudio(holder);
    await openStudio(other);
    await switchPluginOn(holder, 'spatial', 'spatialMONK');
    const rack = rackRow(holder, 'spatial');
    await rack.getByRole('button', { name: /im Raum aktiv$/ }).click();
    await openRoomTab(holder);
    await satellites(holder).selectOption('16');

    // Effekt-Taste per Tastatur: Die Quelle bewegt sich auch beim anderen Nutzer durch die Lautsprecher.
    await rack.getByRole('tab', { name: 'Demo' }).click();
    const effect = rack.getByRole('button', { name: /^Effekt 1:/ });
    await effect.focus();
    await holder.keyboard.press('Enter');
    await expect(effect).toHaveAttribute('aria-pressed', 'true');
    await switchPluginOn(other, 'drop', 'dropMONK');
    await openAudio(other);
    await expect(label(other)).toContainText('16', { timeout: 20_000 });
    expect((await measure(other, 5)).seen).toBeGreaterThan(5);

    // Neu laden und kurzer Leitungsabriss: Raum und Bahn kommen aus der Session zurück, der Ton läuft weiter.
    await other.reload();
    await entryButton(other).click();
    await expect(other.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 25_000 });
    await openAudio(other);
    await expect(label(other)).toContainText('16', { timeout: 20_000 });
    await otherCtx.setOffline(true);
    const offline = await measure(other, 3);
    await otherCtx.setOffline(false);
    expect(offline.channels).toBe(16);
    expectRealtime(offline);

    // Handygröße: nichts ragt über den Rand.
    await holder.setViewportSize({ width: 390, height: 844 });
    for (const tab of ['Objekte', 'Raum', 'Pfade', 'Demo']) {
      await rack.getByRole('tab', { name: tab }).click();
      const wide = await rack.evaluate((el) => [...el.querySelectorAll('*')].filter((x) => {
        const r = x.getBoundingClientRect(); return r.width > 0 && r.right > document.documentElement.clientWidth + 1;
      }).length);
      expect(wide, tab).toBe(0);
    }

    // Aus: beide hören wieder das normale Stereo.
    await switchPluginOff(holder, 'spatial', 'spatialMONK');
    await expect(label(other)).toContainText('Stereo 2.0', { timeout: 15_000 });
    for (const e of errors) expect(e.pageErrors).toEqual([]);
  } finally {
    await Promise.all([holderCtx.close(), otherCtx.close()]);
  }
});
