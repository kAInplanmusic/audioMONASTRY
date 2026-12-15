import { describe, expect, it } from 'vitest';
import {
  CONTRACT_BY_ID, SPATIAL_CAPABILITIES, pathLatencyFrames,
} from '../src/plugins/pluginContract';
import { signalStageOf } from '../src/plugins/signalChain';
import { resolveSpatialOutput } from '../src/core/spatial/v2/outputPolicy';

describe('SP-P0-06 Kanal-Insert und Spatial-Main-Ausgang getrennt', () => {
  it('Kanal-Insert entspricht dem Vertrag und ist latenzfrei (PDC)', () => {
    const insert = SPATIAL_CAPABILITIES.channelInsert;
    const contract = CONTRACT_BY_ID[insert.pluginId];
    expect(contract.insertScope).toBe(insert.insertScope);
    expect(contract.intrinsicLatencyFrames).toBe(insert.latencyFrames);
    expect(contract.producesAudio).toBe(insert.producesAudio);
    expect(pathLatencyFrames(['spatial'])).toBe(0);
    expect(signalStageOf('spatial')).toBeNull();
  });

  it('Spatial-Main ist ein eigener Ausgang ausserhalb der Master-Kette', () => {
    const main = SPATIAL_CAPABILITIES.spatialMainOutput;
    expect(main.inMasterChain).toBe(false);
    const unverified = resolveSpatialOutput(main.outputMode, 16, null);
    expect(unverified.mode).toBe(main.fallbackMode);
    const verified = resolveSpatialOutput(main.outputMode, 16, {
      deviceId: 'dev', verifiedDiscreteOutputs: 16, isVerified: true,
    });
    expect(verified.mode).toBe(main.outputMode);
    expect(verified.channels).toBe(16);
  });
});
