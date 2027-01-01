import { describe, expect, it } from 'vitest';
import { MidiImplementation, MIDI_CHART } from '../src/core/midi/implementation';

describe('MIDI-Implementierung', () => {
  it('empfängt Note und CC und kennt das Chart', () => {
    const midi = new MidiImplementation();
    const got = midi.receive([0x90, 60, 100, 0xb0, 7, 64]);
    expect(got.events.map((e) => e.type)).toEqual(['noteOn', 'cc']);
    expect(got.controls).toHaveLength(2);
    expect(MIDI_CHART.receive).toContain('MPE');
    expect(MIDI_CHART.send).toContain('Identity Request');
    expect(midi.whoAreYou()[0]).toBe(0xf0);
  });
});
