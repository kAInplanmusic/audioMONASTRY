import { describe, expect, it } from 'vitest';
import { parseDx7Sysex, patchToDx7Sysex, sanitizeDx7Patch } from '../src/core/instrument/dx7Sysex';
import { DX7_PRESETS } from '../src/core/instrument/dx7Presets';

/** Einzelklang (155 Byte) → gepackte 128-Byte-Form der Bank, unabhängig vom Parser aufgeschrieben. */
function pack(v: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < 6; i++) {
    const o = v.subarray(i * 21, i * 21 + 21);
    out.push(...o.subarray(0, 11), o[11] | (o[12] << 2), o[13] | (o[20] << 3), o[14] | (o[15] << 2), o[16], o[17] | (o[18] << 1), o[19]);
  }
  const g = v.subarray(126);
  out.push(...g.subarray(0, 8), g[8], g[9] | (g[10] << 3), ...g.subarray(11, 15), g[15] | (g[16] << 1) | (g[17] << 4), g[18], ...g.subarray(19, 29));
  return out;
}
function bank(): Uint8Array {
  const data = Array.from({ length: 32 }, (_, i) => pack(patchToDx7Sysex(DX7_PRESETS[i % DX7_PRESETS.length]).subarray(6, 161))).flat();
  const sum = data.reduce((a, b) => a + b, 0);
  return new Uint8Array([0xf0, 0x43, 0, 9, 0x20, 0, ...data, (128 - (sum & 127)) & 127, 0xf7]);
}

describe('DX7-SysEx (Einzelklang und 32er-Bank)', () => {
  it('Einzelklang: 163 Byte, Kopf, Operator 6 zuerst, verlustfrei hin und zurück', () => {
    for (const preset of DX7_PRESETS) {
      const bytes = patchToDx7Sysex(preset);
      expect(bytes.length).toBe(163);
      expect([...bytes.subarray(0, 6)]).toEqual([0xf0, 0x43, 0, 0, 1, 0x1b]);
      expect(bytes[6 + 16]).toBe(preset.operators[5].level);
      const [back] = parseDx7Sysex(bytes);
      // Namen sind im Format auf 10 ASCII-Zeichen begrenzt.
      expect({ ...back, name: '' }).toEqual({ ...preset, name: '' });
    }
  });

  it('32er-Bank: 4104 Byte ergeben 32 vollständige Klänge', () => {
    const bytes = bank();
    expect(bytes.length).toBe(4104);
    const voices = parseDx7Sysex(bytes);
    expect(voices).toHaveLength(32);
    voices.forEach((v, i) => expect({ ...v, name: '' }).toEqual({ ...DX7_PRESETS[i % DX7_PRESETS.length], name: '' }));
    // Rohform ohne Kopf.
    expect(parseDx7Sysex(bytes.subarray(6, 6 + 4096))).toHaveLength(32);
  });

  it('beschädigte, zu kurze und fremde Dateien werden mit Grund abgelehnt', () => {
    const broken = bank();
    broken[100] ^= 5;
    expect(() => parseDx7Sysex(broken)).toThrow(/beschädigt/);
    expect(() => parseDx7Sysex(bank().subarray(0, 900))).toThrow(/beschädigt/);
    expect(() => parseDx7Sysex(new Uint8Array(10))).toThrow(/Keine DX7/);
  });

  it('Session-Stand wird auf gültige Werte gebracht', () => {
    const p = sanitizeDx7Patch({ algorithm: 99, feedback: -3, operators: [{ level: 500, coarse: 'x', rates: [1, NaN] }] });
    expect([p.algorithm, p.feedback, p.operators.length, p.operators[0].level, p.operators[0].coarse]).toEqual([32, 0, 6, 99, 1]);
    expect(p.operators[0].rates).toEqual([1, 99, 99, 80]);
  });
});
