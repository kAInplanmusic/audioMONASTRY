import { test, expect, type Browser, type Page } from '@playwright/test';
import { newStudioContext, resetSession } from './helpers/studioAuth';
import { entryButton, rackRow, switchPluginOn } from './helpers/studioNav';

/**
 * dropMONK am Main-Ausgang (/master-out), ein DJ, der dropMONK selbst hält:
 * Übergang zwischen zwei Titeln im Takt, Pad mit Tonhöhe und Schleife.
 */
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: Autoplay-Schalter und Mehrkontext-Session');
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'], ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}) } });
test.setTimeout(140_000);

/** Titel aus kurzen Klicks (120 BPM). B beginnt mit 0,25 s Pause: sein erster Schlag liegt nicht am Anfang. */
const A = { name: 'Klicktitel A', url: '/api/media/r2/klick-a.wav', hz: 1000, first: 0 };
const B = { name: 'Klicktitel B', url: '/api/media/r2/klick-b.wav', hz: 6000, first: 0.25 };
function wav(t: typeof A, seconds = 150): Buffer {
  const sr = 24_000, n = sr * seconds, out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sr, 24); out.writeUInt32LE(sr * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = i / sr - t.first, beat = s % 0.5;
    if (s >= 0 && beat < 0.03) out.writeInt16LE(Math.round(32767 * 0.5 * Math.sin(2 * Math.PI * t.hz * beat) * Math.exp(-beat * 120)), 44 + i * 2);
  }
  return out;
}
const AUDIO: Record<string, Buffer> = { 'klick-a.wav': wav(A), 'klick-b.wav': wav(B) };

/** Am Ausgang: Einsätze um 1000 und 6000 Hz und der Pegel je 10 ms (im Audio-Thread), dazu das Spektrum. */
const listen = () => {
  const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
  const heard = { hits: [] as { band: number; t: number }[], rows: [] as { at: number; rms: number }[], bass: () => 0 };
  (window as unknown as { __heard: typeof heard }).__heard = heard;
  const code = `registerProcessor('drop-probe', class extends AudioWorkletProcessor {
    constructor(o) { super(); this.band = o.processorOptions.band; this.quiet = 1e9; this.sum = 0; this.n = 0; }
    process(inputs) {
      const x = inputs[0][0];
      for (let i = 0; x && i < x.length; i++) {
        if (this.band) { if (Math.abs(x[i]) > 0.01) { if (this.quiet > sampleRate * 0.15) this.port.postMessage([(currentFrame + i) / sampleRate]); this.quiet = 0; } else this.quiet++; continue; }
        this.sum += x[i] * x[i];
        if (++this.n >= sampleRate / 100) { this.port.postMessage([Math.sqrt(this.sum / this.n)]); this.sum = 0; this.n = 0; }
      }
      return true;
    } });`;
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
    const res = connect.apply(this, args), ctx = this.context;
    if (args[0] === ctx.destination && ctx instanceof AudioContext) {
      const spectrum = ctx.createAnalyser(), bins = new Float32Array(16384);
      spectrum.fftSize = 32768; connect.call(this, spectrum);
      // Stärkster Ton zwischen 85 und 140 Hz.
      heard.bass = () => {
        spectrum.getFloatFrequencyData(bins);
        const width = ctx.sampleRate / spectrum.fftSize;
        let best = Math.ceil(85 / width);
        for (let i = best; i <= 140 / width; i++) if (bins[i] > bins[best]) best = i;
        return best * width;
      };
      void ctx.audioWorklet.addModule(url).then(() => {
        for (const band of [0, 1000, 6000]) {
          const probe = new AudioWorkletNode(ctx, 'drop-probe', { numberOfOutputs: 0, processorOptions: { band } });
          probe.port.onmessage = (e) => { if (band) heard.hits.push({ band, t: e.data[0] }); else heard.rows.push({ at: performance.now(), rms: e.data[0] }); };
          if (!band) { connect.call(this, probe); continue; }
          const filter = ctx.createBiquadFilter();
          filter.type = 'bandpass'; filter.frequency.value = band; filter.Q.value = 2;
          connect.call(this, filter); connect.call(filter, probe);
        }
      });
    }
    return res;
  } as typeof AudioNode.prototype.connect;
};
type Heard = { hits: { band: number; t: number }[]; rows: { at: number; rms: number }[]; bass: () => number };
const hits = (page: Page, band: number): Promise<number[]> => page.evaluate((b) => (window as unknown as { __heard: Heard }).__heard.hits.filter((h) => h.band === b).map((h) => h.t), band);
/** Mittlerer Pegel (Median) der letzten `ms`. */
const level = (page: Page, ms = 1000): Promise<number> => page.evaluate((span) => {
  const v = (window as unknown as { __heard: Heard }).__heard.rows.filter((r) => r.at > performance.now() - span).map((r) => r.rms).sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)] ?? 0;
}, ms);

async function studio(browser: Browser) {
  await resetSession();
  const ctx = [await newStudioContext(browser, { viewport: { width: 1920, height: 1080 } }), await newStudioContext(browser)];
  const dj = await ctx[0].newPage();
  await dj.route('**/api/media/r2/**', (r) => {
    const body = AUDIO[new URL(r.request().url()).pathname.split('/').pop() ?? ''];
    return r.fulfill(body ? { status: 200, contentType: 'audio/wav', headers: { 'cross-origin-resource-policy': 'same-origin' }, body } : { status: 404 });
  });
  const rows = [A, B].map((t) => ({ id: t.url, key: t.url, name: t.name, title: t.name, artist: 'Test', url: t.url, bpm: 120, category: 'Techno', genre: 'Techno' }));
  await dj.route('**/api/library*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, music: rows, musicTracks: rows, tracks: rows, samples: [], items: rows }) }));
  await dj.goto('/');
  await entryButton(dj).click();
  await expect(rackRow(dj, 'mixer')).toHaveAttribute('data-plugin-owner', 'me', { timeout: 60_000 });
  const main = await ctx[1].newPage();
  await main.addInitScript(listen);
  await main.goto('/master-out');
  await main.getByRole('button', { name: 'Main-Ausgabe aktivieren' }).click();
  await expect(main.getByText(/Backend-Main (verbunden|aktiv)/)).toBeVisible({ timeout: 30_000 });
  await switchPluginOn(dj, 'drop', 'dropMONK');
  return { dj, main, close: async () => { for (const c of ctx) await c.close().catch(() => undefined); } };
}
async function load(page: Page, side: 'L' | 'R', channel: number, t: typeof A): Promise<void> {
  const deck = page.getByTestId(`deck-${side}`);
  if (side === 'R') await deck.getByRole('button', { name: 'CDJ', exact: true }).click();
  const pick = deck.getByLabel(`Track laden auf Kanal ${channel}`, { exact: true });
  await pick.focus();
  await pick.selectOption(t.url, { timeout: 15_000 });
  await expect(deck.getByTitle('Beat Jump +16')).toBeEnabled({ timeout: 30_000 });
}

test('Übergang: der neue Titel setzt im Main auf dem Schlag ein, danach steht der alte', async ({ browser }) => {
  const { dj, main, close } = await studio(browser);
  try {
    await load(dj, 'L', 1, A);
    await load(dj, 'R', 2, B);
    await dj.getByTestId('deck-L').getByTitle('PLAY/PAUSE (Deck)').click();
    await expect.poll(async () => (await hits(main, A.hz)).length, { timeout: 30_000, message: 'Titel A auf Main' }).toBeGreaterThan(4);
    const drop = rackRow(dj, 'drop');
    await drop.getByRole('group', { name: 'Drop-Modus' }).getByRole('button').last().click();
    await drop.getByLabel('Von Titel').selectOption({ index: 1 });
    await drop.getByLabel('Nach Titel').selectOption({ index: 2 });
    await drop.getByLabel('Länge des Übergangs').selectOption({ index: 0 });
    await drop.getByRole('button', { name: 'Übergang an den DJ' }).click();
    await expect.poll(async () => (await hits(main, B.hz)).length, { timeout: 40_000, message: 'Titel B auf Main' }).toBeGreaterThan(12);
    const [a, b] = [await hits(main, A.hz), await hits(main, B.hz)];
    // Abstand jedes Schlags von B zum nächsten von A, solange beide laufen.
    const off = b.map((t) => a.reduce((best, u) => (Math.abs(t - u) < Math.abs(best) ? t - u : best), 9)).filter((d) => Math.abs(d) < 0.25).map((d) => d * 1000);
    console.log(`Gemeinsame Schläge ${off.length}, Abstand im Main ${Math.min(...off).toFixed(2)} bis ${Math.max(...off).toFixed(2)} ms`);
    expect(off.length).toBeGreaterThan(3);
    expect(Math.max(...off.map(Math.abs))).toBeLessThan(10);
    await expect(dj.getByTestId('deck-L').getByTitle('PLAY/PAUSE (Deck)')).not.toHaveClass(/am-on/, { timeout: 20_000 });
  } finally { await close(); }
});

test('Pad: Schleife läuft auf Main bis ■, die Tonhöhe folgt dem Regler', async ({ browser }) => {
  const { dj, main, close } = await studio(browser);
  try {
    const drop = rackRow(dj, 'drop');
    expect(await level(main)).toBeLessThan(0.001);
    await drop.getByRole('option', { name: /^Buildups/ }).click();
    await drop.getByRole('group', { name: 'Drop-Pads' }).getByRole('button').first().click();
    await drop.getByRole('button', { name: 'Schleife', exact: true }).click();
    const play = async (semitones: number) => {
      await drop.getByLabel('Pad PITCH').fill(String(semitones));
      await drop.getByRole('button', { name: 'Pad an den DJ' }).click({ timeout: 10_000 });
      // Grundton des Pads: 110 Hz, verschoben um den Regler.
      const want = 110 * 2 ** (semitones / 12);
      await expect.poll(() => main.evaluate(() => (window as unknown as { __heard: Heard }).__heard.bass()).then((hz) => Math.abs(hz - want)),
        { timeout: 25_000, message: `Pad mit ${semitones} Halbtönen auf Main` }).toBeLessThan(4);
    };
    await play(-2);
    await play(2);
    // Länger als jedes Pad ohne Schleife (höchstens 8 Takte bei 120 BPM = 16 s).
    await dj.waitForTimeout(18_000);
    const running = await level(main, 2000);
    console.log(`Schleife nach 18 s auf Main: Pegel ${running.toFixed(4)}`);
    expect(running).toBeGreaterThan(0.003);
    await dj.getByRole('button', { name: 'dropMONK stoppen', exact: true }).click();
    await expect.poll(() => level(main), { timeout: 15_000 }).toBeLessThan(0.001);
  } finally { await close(); }
});
