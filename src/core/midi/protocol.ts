/**
 * MIDI-Mapping-Protokoll.
 * Trennt Note, CC, NRPN, RPN, Pitchbend und Aftertouch.
 * Relative Encoder haben drei übliche Kodierungen. 14-Bit-CC ist MSB+LSB.
 */

export type MidiClass = 'note' | 'cc' | 'nrpn' | 'rpn' | 'pitch' | 'aftertouch' | 'sysex' | 'other';
export type RelativeMode = 'raw' | 'signed' | 'offset' | 'signmag';

export function midiClass(messageType: string): MidiClass {
  if (messageType === 'noteOn' || messageType === 'noteOff') return 'note';
  if (messageType === 'cc') return 'cc';
  if (messageType === 'nrpn') return 'nrpn';
  if (messageType === 'rpn') return 'rpn';
  if (messageType === 'pitch') return 'pitch';
  if (messageType === 'sysex') return 'sysex';
  if (messageType === 'polyAftertouch' || messageType === 'channelAftertouch') return 'aftertouch';
  return 'other';
}

/** 7-Bit-Encoderbyte → vorzeichenbehaftete Schritte. */
export function decodeRelative(value: number, mode: RelativeMode = 'raw'): number {
  const v = value & 0x7f;
  if (mode === 'raw') return value;
  if (mode === 'signed') return v >= 64 ? v - 128 : v;
  if (mode === 'offset') return v - 64;
  return v >= 64 ? -(v - 64) : v;
}

export interface Cc14 {
  channel: number;
  controller: number;
  value: number;
}

/** Setzt CC 0–31 (MSB) und CC 32–63 (LSB) zu einem 14-Bit-Wert zusammen. */
export class Cc14Assembler {
  private msb = new Map<string, number>();

  push(channel: number, controller: number, value: number): Cc14 | null {
    const base = controller < 32 ? controller : controller - 32;
    if (base < 0 || base > 31) return null;
    const key = `${channel}:${base}`;
    if (controller < 32) {
      this.msb.set(key, value & 0x7f);
      return null;
    }
    const hi = this.msb.get(key);
    if (hi == null) return null;
    return { channel, controller: base, value: (hi << 7) | (value & 0x7f) };
  }
}
