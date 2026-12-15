import { describe, expect, it } from 'vitest';

import { getPluginRoute } from '../src/core/pluginAudioRouter';
import { SpatialPluginAdapter } from '../src/plugins/adapters/SpatialPluginAdapter';
import { PLUGIN_CONTRACTS } from '../src/plugins/pluginContract';
import { CHANNEL_INSERTS, isChannelInsert, signalStageOf } from '../src/plugins/signalChain';

describe('spatialMONK: eindeutige Kettenposition (Kanal-Insert vor der Summe)', () => {
  it('Vertrag, Signalkette, Router und Adapter stimmen überein', () => {
    const contract = PLUGIN_CONTRACTS.find((c) => c.id === 'spatial');
    expect(contract?.insertScope).toBe('channel');
    expect(CHANNEL_INSERTS).toEqual(['spatial']);
    expect(isChannelInsert('spatial')).toBe(true);
    expect(signalStageOf('spatial')).toBeNull(); // nicht im Summenpfad
    const route = getPluginRoute('spatial');
    expect(route?.isolation).toBe('channel-insert');
    expect(route?.mainFeeder).toBe(false);
    expect(SpatialPluginAdapter.INSERT_SCOPE).toBe(contract?.insertScope);
  });

  it('andere Plugins sind keine Kanal-Inserts; Mixer bleibt Send-Ziel', () => {
    for (const id of ['mixer', 'effect', 'eq', 'dsp', 'master', 'record', 'syntisampler']) {
      expect(isChannelInsert(id)).toBe(false);
      expect(getPluginRoute(id)?.isolation).not.toBe('channel-insert');
    }
    expect(getPluginRoute('mixer')?.isolation).toBe('send');
  });
});
