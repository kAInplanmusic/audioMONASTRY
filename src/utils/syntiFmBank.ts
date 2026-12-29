/**
 * Geladene DX7-Bank im Session-Stand: die Einzelklänge als SysEx-Bytes, base64.
 * So bleibt sie klein (ganze Bank < 7 KB) und wandert mit dem Plugin zum
 * nächsten Halter; auf dem Gerät wird nichts abgelegt.
 */
import { parseDx7Sysex, patchToDx7Sysex } from '../core/instrument/dx7Sysex';
import type { Dx7Patch } from '../core/instrument/fmEngine';
import type { SyntiFmBank } from '../core/instrument/synti/settings';

const MAX_VOICES = 32;

export function bankFromPatches(fileName: string, patches: readonly Dx7Patch[]): SyntiFmBank {
  let binary = '';
  for (const p of patches.slice(0, MAX_VOICES)) for (const b of patchToDx7Sysex(p)) binary += String.fromCharCode(b);
  return { name: fileName.replace(/\.syx$/i, '').slice(0, 40), data: btoa(binary) };
}

export function bankPatches(bank: SyntiFmBank | null): Dx7Patch[] {
  if (!bank) return [];
  try {
    return parseDx7Sysex(Uint8Array.from(atob(bank.data), (c) => c.charCodeAt(0)));
  } catch {
    return [];
  }
}
