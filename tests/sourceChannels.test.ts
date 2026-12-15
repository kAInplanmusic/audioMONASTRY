// @vitest-environment node
/**
 * Kanalnummern der Quell-Plugins: eine Quelle (`src/plugins/sourceChannels.ts`),
 * Vertrag drop=1, song=2, drumsampler=3, syntisampler=4, instru=5, voice=6,
 * sound=7, stem=8. Prüft Bijektion, Signalvertrag, BACKEND_MAIN_ADAPTERS,
 * watchdogNotice und den tatsächlich gespielten Track der Adapter.
 */
import { describe, expect, it } from 'vitest';
import { SOURCE_CHANNEL, SOURCE_CHANNEL_NUMBERS } from '../src/plugins/sourceChannels';
import { CONTRACT_BY_ID } from '../src/plugins/pluginContract';
import { BACKEND_MAIN_ADAPTERS } from '../src/core/audio/backendMainAdapter';
import { watchdogChannelOf, watchdogPluginOf } from '../src/core/audio/live/watchdogNotice';
import { PROCESSOR_WATCHDOG_PLUGINS } from '../src/core/audio/live/workletWatchdog';
import { CANONICAL_PLUGIN_IDS } from '../src/plugins/adapters';
import { SongPluginAdapter } from '../src/plugins/adapters/SongPluginAdapter';
import { VoicePluginAdapter } from '../src/plugins/adapters/VoicePluginAdapter';
import { StemPluginAdapter } from '../src/plugins/adapters/StemPluginAdapter';
import { SoundPluginAdapter } from '../src/plugins/adapters/SoundPluginAdapter';
import { DrumSamplerPluginAdapter } from '../src/plugins/adapters/DrumSamplerPluginAdapter';
import { SyntiSamplerPluginAdapter } from '../src/plugins/adapters/SyntiSamplerPluginAdapter';
import type { PluginRuntimeContext } from '../src/plugins/plugin_interface';
import { isSyncPlugin, setPluginSync } from '../src/core/session/pluginSync';

const CONTRACT = {
  drop: 1, song: 2, drumsampler: 3, syntisampler: 4,
  instru: 5, voice: 6, sound: 7, stem: 8,
} as const;

function ctx(trigger: (track: string) => void): PluginRuntimeContext {
  const audio = new Proxy({ triggerEvent: (t: string) => trigger(t) } as Record<string, unknown>, {
    get: (target, key) => (key in target ? target[key as string] : () => undefined),
  });
  return {
    audio: audio as never,
    userId: 'User1',
    requestLock: () => true,
    releaseLock: () => undefined,
    isLockedByOther: () => false,
    log: () => undefined,
  };
}

describe('Kanalnummern der Quell-Plugins', () => {
  it('Quelle entspricht dem Vertrag', () => {
    expect({ ...SOURCE_CHANNEL_NUMBERS }).toEqual(CONTRACT);
    for (const [id, n] of Object.entries(CONTRACT)) {
      expect(SOURCE_CHANNEL[id as keyof typeof CONTRACT]).toBe(`channel${n}`);
    }
  });

  it('ist eine Bijektion auf channel1..8', () => {
    const nums = Object.values(SOURCE_CHANNEL_NUMBERS).slice().sort((a, b) => a - b);
    expect(nums).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(new Set(Object.keys(SOURCE_CHANNEL_NUMBERS)).size).toBe(8);
  });

  it('Signalvertrag, BACKEND_MAIN_ADAPTERS und watchdogNotice stimmen für alle 16 Plugins', () => {
    for (const id of CANONICAL_PLUGIN_IDS) {
      const n = (CONTRACT as Record<string, number>)[id] ?? null;
      expect(CONTRACT_BY_ID[id]?.channel ?? null, `contract ${id}`).toBe(n);
      const tap = (BACKEND_MAIN_ADAPTERS as Record<string, { tapSource: string | null }>)[id].tapSource;
      expect(tap, `backend ${id}`).toBe(n ? `channel${n}` : null);
      // K1: Master-Inserts (eq/dsp/effect/master) haben eine eigene Watchdog-ID statt eines Quellkanals.
      const proc = (PROCESSOR_WATCHDOG_PLUGINS as readonly string[]).includes(id);
      expect(watchdogChannelOf(id), `watchdog ${id}`).toBe(n ? `channel${n}` : proc ? id : null);
      if (n) expect(watchdogPluginOf(`channel${n}`)).toBe(id);
    }
  });

  const PLAYING = [
    ['song', () => new SongPluginAdapter(), 'play'],
    ['voice', () => new VoicePluginAdapter(), 'play'],
    ['stem', () => new StemPluginAdapter(), 'play'],
    ['sound', () => new SoundPluginAdapter(), 'trigger'],
    ['drumsampler', () => new DrumSamplerPluginAdapter(), 'trigger'],
    ['syntisampler', () => new SyntiSamplerPluginAdapter(), 'trigger'],
  ] as const;

  for (const [id, make, cmd] of PLAYING) {
    it(`${id}-Adapter spielt auf channel${CONTRACT[id]}`, async () => {
      const calls: string[] = [];
      const adapter = make();
      await adapter.initialize(ctx((t) => calls.push(t)));
      if (isSyncPlugin(id)) setPluginSync(id, false);
      const res = await adapter.handleCommand({ name: cmd });
      expect(res).toMatchObject({ ok: true, track: `channel${CONTRACT[id]}` });
      expect(calls).toEqual([`channel${CONTRACT[id]}`]);
      await adapter.dispose();
    });
  }
});
