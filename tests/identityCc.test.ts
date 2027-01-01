import { describe, expect, it } from 'vitest';
import { identityLabel, parseIdentity, parseSysEx } from '../src/core/midi/sysex';
import { MidiStreamParser } from '../src/core/hardware/midiCodec';
import { ccName } from '../src/core/midi/ccNames';

describe('Identity und CC', () => {
  it('liest eine Identity-Reply vollständig', () => {
    const frame = parseSysEx([0x7e, 0x00, 0x06, 0x02, 0x01, 0x02, 0x00, 0x03, 0x00, 1, 0, 0, 0]);
    const id = frame && parseIdentity(frame);
    expect(id?.manufacturer).toEqual([0x01]);
    expect(id?.family).toBe(2);
    expect(id?.model).toBe(3);
    expect(id && identityLabel(id)).toContain('v1.0.0.0');
  });

  it('trennt Channel-Mode und setzt 14-Bit-CC', () => {
    const p = new MidiStreamParser();
    const mode = p.push([0xb0, 123, 0]);
    expect(mode[0].type).toBe('channelMode');
    p.push([0xb0, 7, 0x12]);
    const hi = p.push([0xb0, 39, 0x34]);
    expect(hi.some((e) => e.type === 'cc14' && e.type === 'cc14' && 'value' in e && e.value === ((0x12 << 7) | 0x34))).toBe(true);
    expect(ccName(7)).toBe('Lautstärke');
    expect(ccName(123)).toBe('All Notes Off');
  });
});
