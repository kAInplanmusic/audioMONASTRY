import { test, expect } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, rackRow, switchPluginOn } from './helpers/studioNav';

/**
 * drumsamplerMONK im Takt: Die Schläge kommen aus dem Audio-Takt. Gemessen am Tonausgang des Browsers,
 * während die Oberfläche absichtlich hängt – früher löste sie jeden Schlag selbst aus.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter');
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(120_000);

/** Schläge direkt im Audio-Thread zählen: Zeitpunkt jedes Einsatzes am Ausgang. */
const listen = () => {
  const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
  const hits: { ctx: number; t: number }[] = [];
  (window as unknown as { __hits: typeof hits }).__hits = hits;
  const code = `registerProcessor('hit-probe', class extends AudioWorkletProcessor {
    constructor() { super(); this.quiet = 1e9; this.env = 0; }
    process(inputs) {
      const x = inputs[0][0];
      for (let i = 0; x && i < x.length; i++) {
        if (Math.abs(x[i]) > 0.02) { if (this.quiet > sampleRate * 0.1) this.port.postMessage((currentFrame + i) / sampleRate); this.quiet = 0; } else this.quiet++;
      }
      return true;
    } });`;
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  let serial = 0;
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
    const res = connect.apply(this, args), ctx = this.context;
    if (args[0] === ctx.destination && ctx instanceof AudioContext) {
      const id = ++serial;
      void ctx.audioWorklet.addModule(url).then(() => {
        const probe = new AudioWorkletNode(ctx, 'hit-probe', { numberOfOutputs: 0 });
        probe.port.onmessage = (e) => hits.push({ ctx: id, t: e.data as number });
        connect.call(this, probe);
      });
    }
    return res;
  } as typeof AudioNode.prototype.connect;
};

test('Vier-Viertel-Kick bleibt auf die Millisekunde im Takt, auch wenn die Oberfläche hängt', async ({ browser }) => {
  await resetSession();
  const ctx = await newStudioContext(browser, { viewport: { width: 1600, height: 1000 } });
  try {
    const page = await ctx.newPage();
    await page.addInitScript(listen);
    await page.goto('/');
    await entryButton(page).click();
    await switchPluginOn(page, 'drumsampler', 'drumsamplerMONK');
    const drums = rackRow(page, 'drumsampler');
    // Kurzer Klang, damit jeder Schlag einzeln zu erkennen ist.
    await drums.getByRole('button', { name: /Rim|Closed|Clap/i }).first().click();
    await drums.getByRole('button', { name: 'FOUR', exact: true }).click();
    await page.getByRole('button', { name: '▶ PLAY' }).first().click();
    await page.waitForTimeout(3000);
    const from = await page.evaluate(() => (window as unknown as { __hits: unknown[] }).__hits.length);
    // 6 s lang blockiert die Oberfläche jeweils 180 ms am Stück.
    await page.evaluate(async () => {
      for (const end = performance.now() + 6000; performance.now() < end;) {
        for (const stop = performance.now() + 180; performance.now() < stop;) { /* absichtlich beschäftigt */ }
        await new Promise((r) => setTimeout(r, 20));
      }
    });
    const hits = await page.evaluate((n) => (window as unknown as { __hits: { ctx: number; t: number }[] }).__hits.slice(n), from);
    // Der Kontext mit den meisten Schlägen ist der Tonausgang; andere Kontexte (Vorhören) bleiben außen vor.
    const byContext = new Map<number, number[]>();
    for (const h of hits) byContext.set(h.ctx, [...(byContext.get(h.ctx) ?? []), h.t]);
    const best = [...byContext.values()].sort((x, y) => y.length - x.length)[0] ?? [];
    const gaps = best.slice(1).map((t, i) => t - best[i]);
    const beat = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
    const off = gaps.map((g) => Math.abs(g - beat) * 1000);
    console.log(`Schläge ${best.length}, Viertel ${(beat * 1000).toFixed(2)} ms, größte Abweichung ${Math.max(...off).toFixed(2)} ms`);
    expect(best.length).toBeGreaterThan(8);
    expect(Math.max(...off)).toBeLessThan(1);
  } finally { await ctx.close().catch(() => undefined); }
});
