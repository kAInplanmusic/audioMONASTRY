import { describe, expect, it, vi } from 'vitest';
import { V2OutputGraph } from '../src/core/audio/V2OutputGraph';
import { SpatialBus } from '../src/audio/spatialBus';
import { SPATIAL_SETUPS } from '../src/utils/spatialMath';
import type { IProcessingContext } from '../src/core/audio/types';

/**
 * SP-P0-02 Routing-Inventar je Modus:
 *  - Hörbarer Ausgang: ausschließlich V2OutputGraph (ein Ausgangsknoten je Layout).
 *  - Legacy-SpatialBus (audioEngine): ohne Ziel und ohne Legacy-Freigabe -> kein Graph.
 *  - Spatial-Main: nur Entscheidung (outputPolicy), verbindet keine Nodes.
 */
const CTX: IProcessingContext = { sampleRate: 48000, bufferSize: 128, quantum: 128 / 48000, currentTime: 0 };
const nodeCount = (g: V2OutputGraph) => (g.graph as unknown as { nodes: Map<string, unknown> }).nodes.size;

describe('SP-P0-02 kein Signal doppelt am Ausgang', () => {
  it('V2OutputGraph hält je Layout genau einen Ausgangsknoten, auch nach Wechseln', () => {
    const g = new V2OutputGraph(48000);
    const left = new Float32Array(128).fill(0.5);
    const right = new Float32Array(128).fill(0.5);
    for (const id of ['stereo', '2.1', '4.0', '16.0', '32.0', 'stereo', '16.2', 'stereo']) {
      g.setLayout(id);
      expect(nodeCount(g)).toBe(2); // Quelle + ein Ausgang
      g.setInputStereo(left, right);
      const out = g.render(CTX);
      expect(out).not.toBeNull();
      for (const ch of out!) for (const v of ch) expect(Math.abs(v)).toBeLessThanOrEqual(0.5 + 1e-6);
    }
    g.setLayout('stereo');
    g.setInputStereo(left, right);
    const out = g.render(CTX)!;
    expect(Array.from(out[0])).toEqual(Array.from(left));
    expect(Array.from(out[1])).toEqual(Array.from(right));
  });

  it('Legacy-SpatialBus in der Engine-Konfiguration baut für kein Setup/Modus einen zweiten Ausgang', () => {
    const connects: unknown[] = [];
    const n = () => ({ connect: vi.fn((...a: unknown[]) => connects.push(a)), disconnect: vi.fn() });
    const ctx = {
      currentTime: 0, sampleRate: 48000,
      createChannelSplitter: vi.fn(n), createChannelMerger: vi.fn(n),
      createGain: vi.fn(() => ({ ...n(), gain: { value: 0, setTargetAtTime: vi.fn() } })),
    } as unknown as AudioContext;
    const master = n();
    const bus = new SpatialBus({
      getContext: () => ctx,
      getMasterOut: () => master as unknown as AudioNode,
      getDestination: () => null, // wie audioEngine
      getOutputGain: () => null,
      setChannelPan: () => {},
    });
    for (const mode of ['ON_TOP', 'SEPARATION'] as const) {
      bus.setMode(mode);
      for (const s of SPATIAL_SETUPS) { bus.reset(); bus.setSetup(s.id); expect(bus.isEnabled).toBe(false); }
    }
    expect(master.connect).not.toHaveBeenCalled();
    expect(connects).toHaveLength(0);
    bus.reset();
  });
});
