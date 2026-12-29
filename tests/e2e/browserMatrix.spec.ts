import { test, expect } from '@playwright/test';
import { entryButton } from './helpers/studioNav';

/**
 * K2 Browser-Testmatrix: App-Shell lädt und der Fähigkeits-Hinweis entspricht
 * der tatsächlichen Engine. Erwartung wird im selben Browser über dieselben
 * Globals ermittelt und zusätzlich gegen bekannte Engine-Eigenschaften geprüft.
 */
test('Fähigkeits-Hinweis passt zur Engine', async ({ page, browserName }) => {
  const res = await page.goto('/');
  expect(res?.headers()['cross-origin-opener-policy']).toBe('same-origin');
  expect(res?.headers()['cross-origin-embedder-policy']).toMatch(/^(credentialless|require-corp)$/);
  await expect(page).toHaveTitle(/audioMONASTRY/);

  const actual = await page.evaluate(() => {
    const ctx = (window as unknown as { AudioContext?: { prototype: object } }).AudioContext?.prototype ?? {};
    return {
      audioWorklet: typeof AudioWorkletNode === 'function' && 'audioWorklet' in ctx,
      sharedArrayBuffer: typeof SharedArrayBuffer === 'function' && crossOriginIsolated === true,
      webMidi: typeof (navigator as { requestMIDIAccess?: unknown }).requestMIDIAccess === 'function',
      setSinkId: 'setSinkId' in ctx || 'setSinkId' in HTMLMediaElement.prototype,
      offscreenCanvas: typeof OffscreenCanvas === 'function',
    };
  });
  const missing = Object.entries(actual).filter(([, ok]) => !ok).map(([id]) => id);

  // Bekannte Engine-Abweichungen (Stand Playwright 1.62).
  if (browserName === 'chromium') {
    expect(actual.webMidi && actual.setSinkId && actual.audioWorklet).toBe(true);
    // COOP/COEP vom Server: Seite ist isoliert, SharedArrayBuffer verfügbar.
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    expect(actual.sharedArrayBuffer).toBe(true);
  }
  if (browserName === 'webkit') expect(actual.webMidi).toBe(false);

  const notice = page.getByTestId('capability-notice');
  if (missing.length === 0) {
    await expect(notice).toHaveCount(0);
    return;
  }
  await expect(notice).toBeVisible();
  const shown = await notice.locator('li').evaluateAll((els) => els.map((e) => e.getAttribute('data-capability')));
  expect(shown).toEqual(missing);
  if (missing.includes('webMidi')) {
    await expect(notice).toContainText('Kein WebMIDI in diesem Browser – MIDI-Controller nicht nutzbar; Chrome/Edge verwenden');
  }
});

test('Internet Explorer bekommt einen Hinweis statt einer leeren Seite', async ({ browser }) => {
  const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko' });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByText('Internet Explorer wird nicht unterstützt')).toBeVisible();
    await expect(page.locator('script, form')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

/** Studio öffnen, Tonweg aufbauen und einen Ton am Ausgang des Audio-Graphen messen. Kein Nachweis für echte Lautsprecher. */
test('Studio öffnet und der Ton läuft in Echtzeit', async ({ page, browserName }) => {
  await page.goto('/');
  await entryButton(page).click();
  await expect(page.getByTestId('mixer-desk')).toBeVisible({ timeout: 30_000 });
  interface Engine {
    connectV2LiveOutput(): Promise<boolean>; setChannelGain(c: string, g: number): void;
    v2LiveSink: { getAudioContext(): AudioContext | null; node: AudioNode | null; playOneShot(c: string, id: string, d: () => Float32Array, rate: number, v: number): boolean };
  }
  await expect.poll(() => page.evaluate(() => (window as unknown as { __audioMonastry: { audioEngine: Engine } })
    .__audioMonastry.audioEngine.connectV2LiveOutput()), { timeout: 20_000 }).toBe(true);
  const m = await page.evaluate(async () => {
    const engine = (window as unknown as { __audioMonastry: { audioEngine: Engine } }).__audioMonastry.audioEngine;
    const ctx = engine.v2LiveSink.getAudioContext()!;
    const tap = ctx.createAnalyser();
    engine.v2LiveSink.node!.connect(tap);
    engine.v2LiveSink.playOneShot('channel1', 'e2e-ton', () => new Float32Array(ctx.sampleRate * 12).map((_, i) => 0.4 * Math.sin(2 * Math.PI * 440 * i / ctx.sampleRate)), ctx.sampleRate, 1);
    const block = new Float32Array(tap.fftSize);
    // Wer das Pult hält, hört nur offene Kanäle; das Pult schließt leere Kanäle beim Laden wieder.
    const read = async () => {
      engine.setChannelGain('channel1', 1);
      await new Promise((r) => setTimeout(r, 50));
      tap.getFloatTimeDomainData(block);
      return block.reduce((a, v) => Math.max(a, Math.abs(v)), 0);
    };
    const t0 = performance.now();
    for (let heard = 0; heard < 10 && performance.now() - t0 < 8000;) heard = await read() > 0.05 ? heard + 1 : 0;
    const clock = ctx.currentTime, wall = performance.now();
    let peak = 0, silent = 0, reads = 0;
    const course: string[] = [`Vorlauf ${Math.round(wall - t0)} ms`];
    while (performance.now() - wall < 3000) {
      const p = await read();
      peak = Math.max(peak, p); reads++; if (p < 0.01) silent++;
      course.push(p.toFixed(3));
    }
    const result = { ratio: (ctx.currentTime - clock) / ((performance.now() - wall) / 1000), peak, silent, reads, rate: ctx.sampleRate, state: ctx.state, course: course.join(' ') };
    return result;
  });
  test.info().annotations.push({ type: 'audio', description: `${browserName}: ${JSON.stringify(m)}` });
  console.log(browserName, JSON.stringify(m));
  expect(m.peak).toBeGreaterThan(0.05);
  expect(m.silent).toBe(0);
  expect(m.ratio).toBeGreaterThan(0.95);
});

/** Firefox verbindet Mikrofon und Audio-Kontext nur bei gleicher Abtastrate: VOICE→MIDI muss auch bei 96 kHz Noten hören. */
test('VOICE→MIDI hört das Mikrofon auch bei abweichender Abtastrate', async ({ page, browserName }) => {
  test.skip(browserName !== 'firefox', 'künstliches Mikrofon ist hier nur für Firefox eingerichtet');
  await page.goto('/');
  await page.locator('body').click();
  const m = await page.evaluate(async () => {
    const path = '/src/core/voice/voiceMidiTake.ts';
    const { VoiceMidiRecorder } = await import(/* @vite-ignore */ path) as typeof import('../../src/core/voice/voiceMidiTake');
    const ctx = new AudioContext({ sampleRate: 96_000 });
    await ctx.resume();
    const recorder = new VoiceMidiRecorder(ctx, await navigator.mediaDevices.getUserMedia({ audio: true }));
    recorder.start('channel6', null, () => undefined);
    await new Promise((r) => setTimeout(r, 2000));
    const take = recorder.stop()!;
    await ctx.close();
    return { notes: take.events.filter((e) => e.kind === 'note-on').map((e) => e.note), seconds: take.endSec - take.startSec };
  });
  console.log('mikrofon', browserName, JSON.stringify(m));
  expect(m.notes).toContain(69);
  expect(m.seconds).toBeGreaterThan(1.8);
});
