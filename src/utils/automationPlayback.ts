/**
 * Browser-Anbindung der Automations-Wiedergabe (src/core/automation/automationPlayback.ts).
 * Einmal beim Start: Steuertakt 50 Hz per Timer, nie im Audio-Thread.
 */
import { AutomationPlaybackEngine, AUTOMATION_TICK_MS } from '../core/automation/automationPlayback';
import { SHARED_CLOCK_SECTION, localToServerMs, parseSharedClock } from '../core/audio/live/sharedTransportClock';
import { masterClock } from '../core/clock/MonastryMasterClock';
import { readProjectTempoMap, readProjectTimeSignature } from '../core/session/projectTimeSignature';
import {
  applyAutomationSettings, flushPluginSettings, isPluginSettingsHolder, knownPluginSettingsIds, readPluginSettings,
} from './pluginSettings';

let started = false;

export function startAutomationPlayback(): void {
  if (started) return;
  started = true;
  const engine = new AutomationPlaybackEngine({
    readClock: () => parseSharedClock(readPluginSettings('mixer', { section: SHARED_CLOCK_SECTION })),
    serverNowMs: () => localToServerMs(performance.now(), masterClock.getServerOffsetMs()),
    readMeter: () => ({ tempoMap: readProjectTempoMap(), timeSignature: readProjectTimeSignature() }),
    pluginIds: knownPluginSettingsIds,
    readSettings: (id) => readPluginSettings<Record<string, unknown>>(id),
    isWriter: isPluginSettingsHolder,
    applyLocal: (id, settings, automated) => applyAutomationSettings(id, settings, automated),
    send: (id) => flushPluginSettings(id),
  });
  globalThis.setInterval(() => engine.tick(performance.now()), AUTOMATION_TICK_MS);
}
