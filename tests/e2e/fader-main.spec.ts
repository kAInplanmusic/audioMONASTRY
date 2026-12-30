import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, rackRow } from './helpers/studioNav';

/**
 * Fader und Ton gehören zusammen: Was der DJ am Kanal zieht, muss im Main (/master-out) an derselben
 * Stelle der Musik passieren und als Fahrt ankommen, nicht als Sprung. Gemessen an den Ausgängen.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter und Mehrkontext-Session');
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(110_000);

const URL_A = '/api/media/r2/fader.wav';
/** Dauerton 1000 Hz; alle 5 s wechselt er für 1 s auf 3000 Hz: Marke für die Laufzeit des Tons. */
function wav(seconds = 120): Buffer {
  const sr = 24_000, n = sr * seconds, out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24); out.writeUInt32LE(sr * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(32767 * 0.2 * Math.sin(2 * Math.PI * (Math.floor(i / sr) % 5 === 4 ? 3000 : 1000) * (i / sr))), 44 + i * 2);
  return out;
}
const AUDIO = wav();

/** Pegel und Nulldurchgänge jedes Ausgangs im Audio-Thread, alle 10 ms, mit Wanduhr. */
const record = () => {
  const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
  const log: { id: number; at: number; rms: number; hz: number }[] = [];
  (window as unknown as { __log: typeof log }).__log = log;
  const code = `registerProcessor('level-probe', class extends AudioWorkletProcessor {
    constructor() { super(); this.sum = 0; this.n = 0; this.cross = 0; this.last = 0; }
    process(inputs) {
      const x = inputs[0][0];
      for (let i = 0; x && i < x.length; i++) {
        this.sum += x[i] * x[i]; if (this.last < 0 && x[i] >= 0) this.cross++; this.last = x[i];
        if (++this.n >= sampleRate / 100) { this.port.postMessage([currentTime, Math.sqrt(this.sum / this.n), this.cross * sampleRate / this.n]); this.sum = 0; this.n = 0; this.cross = 0; }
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
        const probe = new AudioWorkletNode(ctx, 'level-probe', { numberOfOutputs: 0 });
        probe.port.onmessage = (e) => {
          const [t, rms, hz] = e.data as number[], stamp = ctx.getOutputTimestamp();
          // Audiozeit → Wanduhr: unabhängig davon, wann die Nachricht im Hauptthread ankommt.
          if (stamp.performanceTime) log.push({ id, at: performance.timeOrigin + stamp.performanceTime + (t - (stamp.contextTime ?? t)) * 1000, rms, hz });
        };
        connect.call(this, probe);
      });
    }
    return res;
  } as typeof AudioNode.prototype.connect;
};
type Row = { at: number; rms: number; hz: number };
/** Verlauf des Ausgangs, an dem der Ton liegt. */
const track = (page: Page, from: number): Promise<Row[]> => page.evaluate((since) => {
  const by = new Map<number, Row[]>();
  for (const r of (window as unknown as { __log: (Row & { id: number })[] }).__log) if (r.at >= since) by.set(r.id, [...(by.get(r.id) ?? []), r]);
  return [...by.values()].sort((a, b) => Math.max(...b.map((r) => r.rms)) - Math.max(...a.map((r) => r.rms)))[0] ?? [];
}, from) as Promise<Row[]>;

async function openStudio(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  await page.addInitScript(record);
  await page.route('**/api/media/r2/**', (r) => r.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'cross-origin-resource-policy': 'same-origin' }, body: AUDIO }));
  const rows = [{ id: URL_A, key: URL_A, name: 'Fadertitel', title: 'Fadertitel', artist: 'Test', url: URL_A, bpm: 120, category: 'Techno', genre: 'Techno' }];
  await page.route('**/api/library*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, music: rows, musicTracks: rows, tracks: rows, samples: [], items: rows }) }));
  await page.goto('/');
  await entryButton(page).click();
  await expect(rackRow(page, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 60_000 });
  return page;
}

test('Faderfahrt am Pult kommt im Main als Fahrt an und an derselben Stelle der Musik', async ({ browser }) => {
  await resetSession();
  const ctx = [await newStudioContext(browser, { viewport: { width: 1920, height: 1080 } }), await newStudioContext(browser)];
  try {
    const dj = await openStudio(ctx[0]);
    const main = await ctx[1].newPage();
    await main.addInitScript(record);
    await main.goto('/master-out');
    await main.getByRole('button', { name: 'Main-Ausgabe aktivieren' }).click();
    await expect(main.getByText(/Backend-Main (verbunden|aktiv)/)).toBeVisible({ timeout: 30_000 });
    const deck = dj.getByTestId('deck-L');
    const pick = deck.getByLabel('Track laden auf Kanal 1', { exact: true });
    await pick.focus();
    await pick.selectOption(URL_A, { timeout: 15_000 });
    await expect(deck.getByTitle('Beat Jump +16')).toBeEnabled({ timeout: 30_000 });
    await deck.getByTitle('PLAY/PAUSE (Deck)').click();
    await expect.poll(async () => Math.max(0, ...(await track(main, Date.now() - 500)).map((r) => r.rms)), { timeout: 40_000, message: 'Titel läuft auf Main' }).toBeGreaterThan(0.02);

    // Laufzeit des Tons: dieselbe Marke (3000 Hz) am Pult und am Main.
    const from = Date.now();
    await dj.waitForTimeout(7500);
    const mark = (rows: Row[]) => rows.find((r, i) => i > 3 && r.hz > 2500 && rows[i - 3].hz < 1500 && r.rms > 0.01)?.at ?? NaN;
    const heard = mark(await track(dj, from)), delay = mark((await track(main, heard)).filter((r) => r.at > heard)) - heard;

    // Fahrt nach unten: 40 Schritte in 2 s.
    const fader = dj.getByRole('slider', { name: 'Kanalfader 1', exact: true });
    const box = (await fader.boundingBox())!;
    const x = box.x + box.width / 2, start = Date.now();
    await dj.mouse.move(x, box.y + box.height * 0.25); await dj.mouse.down();
    for (let i = 1; i <= 40; i++) { await dj.mouse.move(x, box.y + box.height * (0.25 + 0.7 * i / 40)); await dj.waitForTimeout(45); }
    await dj.mouse.up();
    await dj.waitForTimeout(3500);

    const [a, b] = [await track(dj, start), await track(main, start)];
    /** Zeitpunkt, ab dem der Pegel unter einem Anteil des Anfangs liegt. */
    const below = (rows: Row[], part: number) => { const top = rows.slice(0, 20).reduce((s, r) => s + r.rms, 0) / 20; return rows.find((r) => r.rms < top * part)?.at ?? NaN; };
    const lag = [0.8, 0.6, 0.4, 0.2].map((p) => Math.round(below(b, p) - below(a, p)));
    const steps = b.slice(1).map((r, i) => Math.abs(r.rms - b[i].rms) / Math.max(...b.map((q) => q.rms)));
    console.log(`Ton im Main ${Math.round(delay)} ms nach dem Pult; Fader bei 80/60/40/20 %: ${lag.join(' / ')} ms; größter Sprung in 10 ms: ${(Math.max(...steps) * 100).toFixed(1)} %`);
    for (const l of lag) expect(Math.abs(l - delay)).toBeLessThan(150);
    expect(Math.max(...steps)).toBeLessThan(0.1);
  } finally { for (const c of ctx) await c.close().catch(() => undefined); }
});
