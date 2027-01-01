import { describe, expect, it } from 'vitest';
import { identityRequest, isIdentityReply, parseSysEx, sysexAddress } from '../src/core/midi/sysex';
import { MpeEngine } from '../src/core/midi/mpe';

describe('SysEx und MPE', () => {
  it('liest Universal-SysEx und baut eine Identity-Anfrage', () => {
    const frame = parseSysEx([0x7e, 0x00, 0x06, 0x02, 0x01]);
    expect(frame && isIdentityReply(frame)).toBe(true);
    expect(frame && sysexAddress(frame)).toBe('sysex:7e:2');
    expect(identityRequest()).toEqual([0xf0, 0x7e, 0x7f, 0x06, 0x01, 0xf7]);
  });

  it('MPE: RPN 6 öffnet Member, Note und Pitchbend gehören zusammen', () => {
    const mpe = new MpeEngine();
    expect(mpe.config(1, 6, 2)).toBe(true);
    const on = mpe.event(2, 'noteOn', 60, 100);
    expect(on?.on).toBe(true);
    const bent = mpe.event(2, 'pitch', 0, 9000);
    expect(bent?.note).toBe(60);
    expect(bent?.pitch).toBe(9000);
    expect(mpe.event(1, 'noteOn', 60, 100)).toBeNull();
  });
});
