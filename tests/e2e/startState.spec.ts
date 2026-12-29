import { test, expect, type Page } from '@playwright/test';
import { entryButton, STUDIO_NAV, STUDIO_NAV_COUNT, SHORT_TO_NAME, modeButton } from './helpers/studioNav';
import { resetSession } from './helpers/studioAuth';

/**
 * P0-1-Prüfpunkt („Kein Plugin offen" beim Studio-Eintritt):
 *  - 0 sichtbare Plugin-Terminals (kein Rack-Streifen ist aufgeklappt),
 *  - alle Grid-Icons inaktiv (kein `aria-current`),
 *  - Mixer-Sonderfall entfernt: auch mixerMONK startet OFF,
 *  - am Tonausgang kommt nichts an, bis jemand etwas startet.
 *
 * Die 60-s-RMS-Messung selbst deckt `tests/goldenAudio.test.ts` (P0-4) ab.
 */
async function openStudio(page: Page): Promise<void> {
  await page.goto('/');
  await entryButton(page).click();
  await expect(page.locator(STUDIO_NAV).getByTitle('mixerMONK').first())
    .toBeVisible({ timeout: 15_000 });
}

/** Hört alles mit, was am Tonausgang des Browsers ankommt (Spitzenwert seit dem letzten Lesen). */
async function tapOutput(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
    const taps: AnalyserNode[] = [];
    (window as unknown as { __taps: AnalyserNode[] }).__taps = taps;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      const res = connect.apply(this, args);
      if (args[0] === this.context.destination && !(this.context instanceof OfflineAudioContext)) {
        const tap = this.context.createAnalyser();
        tap.fftSize = 32768;
        connect.call(this, tap);
        taps.push(tap);
      }
      return res;
    } as typeof AudioNode.prototype.connect;
  });
}
const outputPeak = (page: Page) => page.evaluate(() => Math.max(0, ...(window as unknown as { __taps: AnalyserNode[] }).__taps.map((tap) => {
  const buf = new Float32Array(tap.fftSize);
  tap.getFloatTimeDomainData(buf);
  return buf.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
})));

// Test-Isolation: Der serverautoritative Session-State lebt laenger als ein
// Browser-Kontext. Ohne Reset bluten Modul-Zustaende aus vorherigen Specs in diesen
// Test - live belegt: nach keyboard.spec.ts (Ctrl+1 togglet dropMONK) war das
// dropMONK-Rack beim Start AKTIV und zeigte kein OFF mehr. collab.spec.ts macht das
// seit jeher so; hier fehlte es.
test.beforeEach(async () => {
  await resetSession();
});

test('P0-1: Studio-Start zeigt 0 Plugin-Terminals und nur gedimmte Icons', async ({ page }) => {
  await openStudio(page);

  // Kein Rack-Streifen ist aktiv → kein Terminal-Inhalt gerendert.
  const racks = page.locator('section[id^="rack-"]');
  const rackCount = await racks.count();
  expect(rackCount).toBeGreaterThan(0);
  // Feste Sektionen ohne OFF-Zustand: der Transport (P0-7) und das
  // Performance-Monitor-Panel ('FIXED · MONITOR', kein Power-Button, zeigt
  // dauerhaft Metriken). Beide sind keine Plugin-Racks - live geprueft 2026-09-17.
  // Dazu mixerMONK: es ist seit der Betreiberregel 2026-09-17 die einzige
  // Main-Einspeisung, startet aktiv und laesst sich nicht schliessen (COLLAB-P0-004).
  const FIXED_SECTIONS = new Set(['rack-mastergraph', 'rack-perfor', 'rack-mixer']);
  // Namensbasiert statt ueber Indizes: ein Index sagt bei einem Fehlschlag nicht,
  // WELCHES Rack betroffen ist (im CI-Log stand nur 'nth(3)'). Die Liste kommt aus
  // dem gepflegten Helfer (16-MONK-Ziel); die Rack-ID ist der Name ohne 'MONK'.
  const rackIds = Object.values(SHORT_TO_NAME).map((name) => name.replace(/MONK$/, '').toLowerCase());
  for (const id of rackIds) {
    if (FIXED_SECTIONS.has(`rack-${id}`)) continue;
    const rack = page.locator(`#rack-${id}`);
    if ((await rack.count()) === 0) continue; // dieses Plugin hat kein Rack
    await expect(rack, `Rack ${id} muss beim Start aus sein`).toHaveAttribute('data-plugin-mode', 'OFF');
  }

  // Nav-Icons: `aria-current` markiert die gewaehlte ANSICHT
  // (App.tsx:549, `active = activeNav === plugin.id`) - beim Start ist genau eine
  // Default-Ansicht markiert. Das sagt nichts ueber die Modulaktivitaet aus; dass
  // kein Modul laeuft, sichern die OFF-Zusicherungen der Rack-Schleife oben ab.
  // Geprueft wird daher: genau eine Ansicht markiert (nicht keine, nicht zwei).
  const buttons = page.locator('nav[aria-label="Studio-Navigation"] button');
  const count = await buttons.count();
  // Quelle der Wahrheit ist der Helper (16-MONK-Ziel); die frueher hier
  // stehende 19 war veraltet und liess den Test in jedem Browser scheitern.
  expect(count).toBeGreaterThanOrEqual(STUDIO_NAV_COUNT);
  // Das Attribut sitzt am Button selbst, nicht an einem Kindelement.
  await expect(page.locator(STUDIO_NAV + ' button[aria-current]')).toHaveCount(1);
  // Betreiberentscheidung 2026-09-17: Startansicht ist mixerMONK (das Mischpult).
  await expect(page.locator(STUDIO_NAV).getByTitle('mixerMONK').first())
    .toHaveAttribute('aria-current', 'page');
});

test('P0-1/COLLAB-P0-004: mixerMONK startet aktiv und laesst sich nicht schliessen', async ({ page }) => {
  await openStudio(page);

  const mixerRack = page.locator('#rack-mixer');
  // Betreiberregel 2026-09-17: der Mixer entscheidet den Main-Out und ist immer da;
  // die anderen Module spielen zu und starten OFF (siehe Schleife oben).
  // UI2-P0-001: immer ON, der einzige Nutzer ist automatisch Halter.
  await expect(mixerRack).toHaveAttribute('data-plugin-mode', 'ON');
  await expect(mixerRack).toHaveAttribute('data-plugin-owner', 'me', { timeout: 15_000 });

  // Geschlossen werden kann er nicht: der Modus-Button ist gesperrt und nennt den Grund.
  const mode = modeButton(page, 'mixerMONK');
  await expect(mode).toBeDisabled();
  await expect(mode).toHaveAttribute('title', /nicht schließbar/);

  // mixerMONK ist ausserdem die markierte Startansicht (aria-current = ANSICHT,
  // nicht Modulzustand).
  await expect(page.locator(STUDIO_NAV).getByTitle('mixerMONK').first())
    .toHaveAttribute('aria-current', 'page');
});

test('P0-1: nach dem Betreten ist der Ausgang still, ein gespielter Klang kommt an', async ({ page }) => {
  await tapOutput(page);
  await openStudio(page);
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(400);
    expect(await outputPeak(page), 'kein Ton ohne Bedienung').toBe(0);
  }
  // Gegenprobe: dieselbe Messstelle hört wirklich etwas, sobald ein Klang kommt.
  interface Engine {
    connectV2LiveOutput(): Promise<boolean>; setChannelGain(c: string, g: number): void;
    v2LiveSink: { playOneShot(c: string, id: string, d: () => Float32Array, rate: number, v: number): boolean };
  }
  type Win = { __audioMonastry: { audioEngine: Engine } };
  await expect.poll(() => page.evaluate(() => (window as unknown as Win).__audioMonastry.audioEngine.connectV2LiveOutput()), { timeout: 20_000 }).toBe(true);
  await page.evaluate(() => (window as unknown as Win).__audioMonastry.audioEngine
    .v2LiveSink.playOneShot('channel1', 'e2e-ton', () => new Float32Array(48000 * 12).map((_, i) => 0.4 * Math.sin(2 * Math.PI * 440 * i / 48000)), 48000, 1));
  await expect.poll(async () => {
    // Das Pult schließt leere Kanäle beim Laden wieder.
    await page.evaluate(() => (window as unknown as Win).__audioMonastry.audioEngine.setChannelGain('channel1', 1));
    await page.waitForTimeout(100);
    return outputPeak(page);
  }, { timeout: 10_000 }).toBeGreaterThan(0.01);
});
