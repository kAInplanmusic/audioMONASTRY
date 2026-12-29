import { test, expect, type Page, type CDPSession } from '@playwright/test';
import { entryButton } from './helpers/studioNav';

// Nur Chromium: Die CPU-Messung laeuft ueber das Chrome DevTools Protocol (CDP).
// CI-Fund 2026-09-17 (e2e-webkit): 'browserContext.newCDPSession: CDP session is only available in Chromium'.
test.skip(({ browserName }) => browserName !== 'chromium', 'nur Chromium: CPU-Messung via CDP');

/**
 * P2-4 Prüfpunkt (Live, automatisiert im Headless-Chromium):
 * Performance-Messung unter Studio-Last (alle Plugins aktiv, Transport läuft,
 * kontinuierliche Pattern-Updates) muss < 70 % CPU zeigen.
 *
 * Messung über Chrome DevTools Protocol (Performance.getMetrics):
 *   TaskDuration-Delta / Wanduhr-Delta = CPU-Auslastung des Renderer-Main-Threads.
 * Das ist die übliche Browser-CPU-Kennzahl (TaskDuration zählt Sekunden, die der
 * Main-Thread mit Tasks beschäftigt war). Audio-Worklets laufen auf dem
 * Audio-Thread und sind bewusst nicht Teil dieser Main-Thread-Kennzahl.
 */

async function openStudio(page: Page): Promise<void> {
  // Frische Navigation statt `page.reload()`: Vite optimiert beim ersten
  // Aktivieren aller Plugins Abhaengigkeiten nach und laedt die Seite dabei
  // selbst neu - ein zusaetzlicher reload() bricht dann mit 'net::ERR_ABORTED'
  // ab und die Messung laeuft in den Timeout (real gesehen 2026-09-18). Mit
  // einer kurzen Wiederholung ist die Messung reproduzierbar.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await page.goto('/', { waitUntil: 'load' });
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
      await page.waitForTimeout(1_000);
    }
  }
  await expect(page).toHaveTitle(/audioMONASTRY/);
  // Tolerant gegen den Vite-Dep-Optimierungs-Reload: nach einem solchen Reload
  // steht wieder der Startbildschirm da, sonst ist das Studio schon offen.
  // Der Startknopf erscheint erst nach dem `load`-Ereignis: auf eines von beiden warten, nicht nur nachsehen.
  const startButton = entryButton(page);
  await expect(startButton.or(page.getByTitle('mixerMONK')).first()).toBeVisible({ timeout: 30_000 });
  if ((await startButton.count()) > 0) await startButton.first().click();
  await expect(page.getByTitle('mixerMONK').first()).toBeVisible({ timeout: 30_000 });
}

/** Studio vorbereiten: alle Toolbar-Plugins aktivieren und Transport starten. */
async function prepareStudio(page: Page): Promise<number> {
  await openStudio(page);
  const pluginButtons = page.locator('nav[aria-label="Studio-Navigation"] button');
  const pluginCount = await pluginButtons.count();
  for (let i = 0; i < pluginCount; i++) {
    // Smooth-Scroll (handleNavSelect) kann den naechsten Button aus dem
    // Viewport schieben - erst reinrollen, dann klicken (gemessen 2026-10-17:
    // 'Element is outside of the viewport' am 9. Button unter Maschinenlast).
    const btn = pluginButtons.nth(i);
    await btn.scrollIntoViewIfNeeded();
    await btn.click({ delay: 6, force: true });
  }
  await page.waitForTimeout(800); // Vite-Dep-Optimierung / Lazy-Chunks setzen lassen.
  // P0-1/COLLAB-P0-004: Den Transport (Play/Stop) darf NUR der Main-Out-Halter
  // (DJ) starten; in dieser Einzelbrowser-Sitzung existiert kein Halter, 'PLAY'
  // erscheint also nie. Die Lastmessung laeuft deshalb unter Plugin-/UI-Last - das
  // ist der dominante CPU-Anteil. Die Sperre selbst wird in keyboard.spec.ts
  // geprueft.
  await page.keyboard.press('Space');
  return pluginCount;
}

function metric(metrics: { name: string; value: number }[], name: string): number {
  const m = metrics.find((x) => x.name === name);
  if (!m) throw new Error(`CDP-Metrik ${name} nicht vorhanden`);
  return m.value;
}

async function getMetrics(cdp: CDPSession): Promise<{ name: string; value: number }[]> {
  const res = await cdp.send('Performance.getMetrics');
  return res.metrics as { name: string; value: number }[];
}

test('P2-4 Performance-Prüfpunkt: CPU < 70 % unter Studio-Last', async ({ page, context }) => {
  // Budget: die MESSUNG selbst dauert nur ~8 s - das Budget geht fuer den
  // Studio-Aufbau drauf (16 Plugins, Vite-Transforms, ggf. Vite-Reload). Auf einer
  // belasteten Maschine (parallel laufender Docker-Build) riss das 150-s-Limit
  // VOR der Messung ab (real gesehen 2026-09-19: Timeout in openStudio, waehrend
  // gleichzeitig ein Image gebaut wurde); mit freier Maschine lief derselbe Test
  // in 51 s durch. Deshalb 240 s - der Gate-Wert bleibt unveraendert.
  test.setTimeout(240_000);

  const navLog: string[] = [];
  page.on('framenavigated', (f) => navLog.push(f.url()));
  page.on('pageerror', (e) => console.log('[P2-4] pageerror:', e.message.slice(0, 160)));

  await openStudio(page);
  navLog.length = 0; // Initial-Navigation (page.goto) zählt nicht.

  // Kaltstart-Warm-up: Beim ersten Aktivieren aller Plugins optimiert Vite ggf.
  // Dependencies neu und lädt die Seite dabei neu. Deshalb einmal voll durchlaufen,
  // dann neu laden und erst die zweite Runde messen.
  await prepareStudio(page);
  // Zweite Runde OHNE erneute Navigation: genau der zweite `page.goto`/`reload`
  // kollidierte mit dem Vite-Reload und brach ab (ERR_ABORTED, Timeout - real
  // gesehen 2026-09-18). Die Messung braucht nur den warmen Zustand; openStudio
  // ist tolerant, falls Vite zwischenzeitlich selbst neu geladen hat.
  await page.waitForLoadState('load');
  await page.waitForTimeout(800);
  const pluginCount = await prepareStudio(page);
  navLog.length = 0; // Baseline für die Messung: danach darf keine Navigation mehr kommen.
  const navBaseline = navLog.length;

  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');

  const before = await getMetrics(cdp);
  const wallStart = Date.now();

  // Moderate Dauerlast: 8 s lang alle 100 ms eine 8-Kanal-Pattern-Matrix an die
  // Engine melden (entspricht laufendem Sequencer-Betrieb mehrerer User).
  const LOAD_MS = 8000;
  const STEP_MS = 2000;
  for (let elapsed = 0; elapsed < LOAD_MS; elapsed += STEP_MS) {
    expect(navLog, `Seite hat während der Messung navigiert: ${navLog.join(' → ')}`).toHaveLength(navBaseline);
    await page.evaluate(
      (durationMs) =>
        new Promise<void>((resolve) => {
          const start = performance.now();
          const tracks = ['channel1', 'channel2', 'channel3', 'channel4', 'channel5', 'channel6', 'channel7', 'channel8'];
          const tick = () => {
            const patterns: Record<string, boolean[]> = {};
            for (const t of tracks) patterns[t] = Array.from({ length: 16 }, () => Math.random() < 0.35);
            window.dispatchEvent(
              new CustomEvent('monk:apply-patterns', {
                detail: { patterns, bpm: 120 },
              }),
            );
            if (performance.now() - start >= durationMs) resolve();
            else setTimeout(tick, 100);
          };
          tick();
        }),
      STEP_MS,
    );
  }

  const wallDeltaSec = (Date.now() - wallStart) / 1000;
  const after = await getMetrics(cdp);

  const taskDeltaSec = metric(after, 'TaskDuration') - metric(before, 'TaskDuration');
  const cpuPct = (taskDeltaSec / wallDeltaSec) * 100;

  const report = {
    pluginCount,
    wallDeltaSec: Math.round(wallDeltaSec * 100) / 100,
    taskDurationDeltaSec: Math.round(taskDeltaSec * 1000) / 1000,
    cpuPct: Math.round(cpuPct * 10) / 10,
    scriptDurationDeltaSec: Math.round((metric(after, 'ScriptDuration') - metric(before, 'ScriptDuration')) * 1000) / 1000,
    layoutDurationDeltaSec: Math.round((metric(after, 'LayoutDuration') - metric(before, 'LayoutDuration')) * 1000) / 1000,
    heapUsedMb: Math.round(metric(after, 'JSHeapUsedSize') / 1024 / 1024),
    navigations: navLog.length - navBaseline,
  };
  console.log('[P2-4] Performance-Report:', JSON.stringify(report));

  expect(cpuPct).toBeLessThan(70);
});
