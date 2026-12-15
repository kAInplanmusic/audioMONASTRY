import { beforeEach, describe, expect, it, vi } from 'vitest';

// instrumentMONK: die additiven Patches 1..50 gehen über denselben V2-Weg wie
// alle anderen Arten (playSynthesisInstrument → V2SinkEngine.itSynth), nicht
// mehr über die stumme NativeAudioKit-Kette. Nur der Halter steuert.
const engine = vi.hoisted(() => ({
  playSynthesisInstrument: vi.fn(),
  instrumentRelease: vi.fn(),
  instrumentExpression: vi.fn(),
  recordInstrumentCc: vi.fn(),
  recordInstrumentPitchBend: vi.fn(),
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));

import { InstrumentBackend, instrumentBackend } from '../src/core/instrument/InstrumentBackend';
import { InstruPluginAdapter } from '../src/plugins/adapters/InstruPluginAdapter';
import { setPluginSync } from '../src/core/session/pluginSync';
import type { PluginRuntimeContext } from '../src/plugins/plugin_interface';

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => { for (const f of Object.values(engine)) f.mockClear(); });

describe('InstrumentBackend: akustische Patches über den V2-itSynth', () => {
  it('Note-On/Off eines additiven Patches (Violine #11) mit Velocity, Transpose und Notenidentität', async () => {
    const b = new InstrumentBackend();
    await b.load(11);
    b.setParam('transpose', 2);
    b.setParam('gain', 0.5);
    b.noteOn(60, 0.8);
    b.noteOff(60);
    await flush();
    expect(engine.playSynthesisInstrument).toHaveBeenCalledTimes(1);
    const [def, note, vel] = engine.playSynthesisInstrument.mock.calls[0];
    expect(def).toMatchObject({ id: 11, kind: 'acoustic' });
    expect(note).toBe(62);
    expect(vel).toBeCloseTo(0.4);
    // Release trifft die transponierte Note (Stimme im itSynth).
    expect(engine.instrumentRelease).toHaveBeenCalledWith(60, undefined, 62);
  });

  it('Pitchbend/CC11/Sustain wirken auch für additive Patches', async () => {
    const b = new InstrumentBackend();
    await b.load(1);
    b.pitchBend(16383);
    b.controlChange(11, 64);
    b.controlChange(64, 127);
    b.noteOn(60, 1);
    b.noteOff(60);
    await flush();
    expect(engine.instrumentRelease).not.toHaveBeenCalled(); // Pedal hält
    b.controlChange(64, 0);
    await flush();
    expect(engine.instrumentRelease).toHaveBeenCalledWith(60, undefined, 60);
    const exprs = engine.instrumentExpression.mock.calls.map((c) => c[0]);
    expect(exprs.some((e) => e.pitchBendSemis > 1.9)).toBe(true);
    expect(exprs.some((e) => e.gain < 1)).toBe(true);
  });
});

describe('InstruPluginAdapter: Note nur für Halter', () => {
  function ctx(lockedByOther: boolean): PluginRuntimeContext {
    return {
      audio: {} as never, userId: 'u1', requestLock: () => false, releaseLock: () => undefined,
      isLockedByOther: () => lockedByOther, log: () => undefined,
    } as unknown as PluginRuntimeContext;
  }

  it('fremd gesperrt: Note wird abgewiesen, nichts klingt', async () => {
    await instrumentBackend.load(11);
    const a = new InstruPluginAdapter();
    await a.initialize(ctx(true));
    await expect(a.handleCommand({ name: 'note', payload: { note: 60 } })).rejects.toThrow(/locked/);
    await flush();
    expect(engine.playSynthesisInstrument).not.toHaveBeenCalled();
  });

  it('Halter: Note erreicht den V2-itSynth', async () => {
    await instrumentBackend.load(11);
    const a = new InstruPluginAdapter();
    await a.initialize(ctx(false));
    setPluginSync('instru', false);
    await a.handleCommand({ name: 'note', payload: { note: 60 } });
    expect(a.isSyncEnabled()).toBe(false);
    await vi.waitFor(() => {
      expect(engine.playSynthesisInstrument).toHaveBeenCalledWith(expect.objectContaining({ id: 11 }), 60, expect.any(Number));
    });
    setPluginSync('instru', true);
  });
});
