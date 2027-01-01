import { describe, expect, it } from 'vitest';
import { Cc14Assembler, decodeRelative, midiClass } from '../src/core/midi/protocol';

describe('MIDI-Mapping-Protokoll', () => {
  it('trennt die Nachrichtenarten', () => {
    expect(midiClass('nrpn')).toBe('nrpn');
    expect(midiClass('pitch')).toBe('pitch');
    expect(midiClass('noteOff')).toBe('note');
    expect(midiClass('clock')).toBe('other');
  });

  it('dekodiert die drei Encoder-Arten', () => {
    expect(decodeRelative(1, 'signed')).toBe(1);
    expect(decodeRelative(127, 'signed')).toBe(-1);
    expect(decodeRelative(65, 'offset')).toBe(1);
    expect(decodeRelative(63, 'offset')).toBe(-1);
    expect(decodeRelative(65, 'signmag')).toBe(-1);
  });

  it('setzt 14-Bit-CC aus MSB und LSB', () => {
    const a = new Cc14Assembler();
    expect(a.push(1, 7, 0x12)).toBeNull();
    expect(a.push(1, 39, 0x34)).toEqual({ channel: 1, controller: 7, value: (0x12 << 7) | 0x34 });
  });
});
