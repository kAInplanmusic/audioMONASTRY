/**
 * RPN und NRPN vollständig, je MIDI-Kanal.
 * CC 101/100 wählen RPN, 99/98 wählen NRPN. CC 6/38 setzen den Wert.
 * CC 96 zählt hoch, CC 97 runter. 101=127 und 100=127 ist Null.
 */

export const RPN_NAMES: Record<number, string> = {
  0: 'Pitch Bend Range',
  1: 'Fine Tune',
  2: 'Coarse Tune',
  5: 'Modulation Depth',
  6: 'MPE Configuration',
};

export interface ParameterNumber {
  kind: 'rpn' | 'nrpn';
  channel: number;
  parameter: number;
  value: number;
}

interface Slot {
  kind: 'rpn' | 'nrpn';
  number: number | null;
  value: number;
  selected: boolean;
}

const empty = (): Slot => ({ kind: 'rpn', number: null, value: 0, selected: false });

export class ParameterNumberEngine {
  private slots = Array.from({ length: 16 }, empty);

  push(channel: number, controller: number, value: number): ParameterNumber | null {
    const slot = this.slots[(channel - 1) & 0xf];
    const v = value & 0x7f;
    if (controller === 101 || controller === 100 || controller === 99 || controller === 98) {
      return this.select(slot, controller, v);
    }
    if (!slot.selected || slot.number == null) return null;
    if (controller === 6) slot.value = (v << 7) | (slot.value & 0x7f);
    else if (controller === 38) slot.value = (slot.value & 0x3f80) | v;
    else if (controller === 96) slot.value = Math.min(0x3fff, slot.value + 1);
    else if (controller === 97) slot.value = Math.max(0, slot.value - 1);
    else return null;
    return { kind: slot.kind, channel, parameter: slot.number, value: slot.value };
  }

  private select(slot: Slot, controller: number, value: number): null {
    const msb = controller === 101 || controller === 99;
    slot.kind = controller >= 100 ? 'rpn' : 'nrpn';
    const hi = msb ? value : (slot.number ?? 0) >> 7;
    const lo = msb ? (slot.number ?? 0) & 0x7f : value;
    const number = (hi << 7) | lo;
    slot.number = number === 0x3fff && slot.kind === 'rpn' ? null : number;
    slot.selected = slot.number != null;
    return null;
  }
}

export function rpnName(parameter: number): string {
  return RPN_NAMES[parameter] ?? `RPN ${parameter}`;
}
