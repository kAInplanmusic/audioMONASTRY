import { describe, expect, it } from 'vitest';
import { ParameterNumberEngine, rpnName } from '../src/core/midi/parameterNumber';

describe('RPN und NRPN', () => {
  it('setzt NRPN und zählt hoch, Kanäle bleiben getrennt', () => {
    const e = new ParameterNumberEngine();
    e.push(1, 99, 0x01);
    e.push(1, 98, 0x02);
    expect(e.push(1, 6, 0x10)?.value).toBe(0x10 << 7);
    expect(e.push(1, 38, 0x03)).toEqual({ kind: 'nrpn', channel: 1, parameter: 0x82, value: (0x10 << 7) | 0x03 });
    expect(e.push(1, 96, 0)?.value).toBe((0x10 << 7) | 0x04);
    expect(e.push(2, 6, 1)).toBeNull();
  });

  it('RPN 0 ist Pitch Bend Range, Null hebt die Wahl auf', () => {
    const e = new ParameterNumberEngine();
    e.push(1, 101, 0);
    e.push(1, 100, 0);
    expect(e.push(1, 6, 2)?.parameter).toBe(0);
    expect(rpnName(0)).toBe('Pitch Bend Range');
    e.push(1, 101, 127);
    e.push(1, 100, 127);
    expect(e.push(1, 6, 1)).toBeNull();
  });
});
