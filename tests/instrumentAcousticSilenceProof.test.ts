import { describe, expect, it, vi } from 'vitest';
import { InstrumentSynth } from '../src/audio/instrumentSynth';
import { getPatch } from '../src/data/instrumentSynths';

// Befund (TODO J3/J5): die additiven akustischen Instrumente 1..50 laufen über
// die NativeAudioKit-Fassade. Deren Knoten verbinden nichts – ein Note-On
// erreicht kein echtes Audioziel, die Ausgabe ist still.
describe('Befund: additive Instrumente über NativeAudioKit sind stumm', () => {
  it('Note-On berührt den Kanaleingang nie (kein Signalweg)', async () => {
    const target = { connect: vi.fn(), disconnect: vi.fn() };
    const synth = new InstrumentSynth({
      ensureChannelNode: () => {},
      getChannelInput: () => target as unknown as AudioNode,
      getMasterBus: () => null,
      getCurrentTime: () => 0,
    });
    await synth.build(getPatch(11)!);
    expect(synth.isReady).toBe(true);
    synth.noteOn(69);
    // Ein echter Knoten würde das Ziel als AudioNode ansprechen; die Fassade
    // erzeugt keinen nativen Knoten und ruft nichts am Ziel auf.
    expect(target.connect).not.toHaveBeenCalled();
    const envOut = (synth as unknown as { envOut: Record<string, unknown> }).envOut;
    expect(envOut.numberOfOutputs).toBeUndefined();
    expect(envOut.context).toBeUndefined();
    synth.dispose();
  });
});
