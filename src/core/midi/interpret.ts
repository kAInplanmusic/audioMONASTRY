/**
 * SysEx und MPE an den bestehenden Parser hängen.
 * Liefert Zusatz-Events: SysEx-Adresse und MPE-Note mit Pitch, Pressure, Timbre.
 */
import type { ParsedMidiEvent } from '../hardware/midiCodec';
import { MpeEngine, type MpeNote } from './mpe';
import { parseSysEx, sysexAddress, type SysExFrame } from './sysex';

export interface Interpreted {
  sysex?: { address: string; frame: SysExFrame };
  mpe?: MpeNote;
}

export class MidiInterpreter {
  readonly mpe = new MpeEngine();

  push(events: ParsedMidiEvent[]): Interpreted[] {
    const out: Interpreted[] = [];
    for (const ev of events) {
      if (ev.type === 'sysex') {
        const frame = parseSysEx(ev.data);
        if (frame) out.push({ sysex: { address: sysexAddress(frame), frame } });
      } else if (ev.type === 'rpn') {
        this.mpe.config(ev.channel, ev.parameter, ev.value);
      } else if (ev.type === 'noteOn' || ev.type === 'noteOff') {
        const mpe = this.mpe.event(ev.channel, ev.type, ev.note, ev.velocity);
        if (mpe) out.push({ mpe });
      } else if (ev.type === 'pitchBend') {
        const mpe = this.mpe.event(ev.channel, 'pitch', 0, ev.value);
        if (mpe) out.push({ mpe });
      } else if (ev.type === 'channelAftertouch') {
        const mpe = this.mpe.event(ev.channel, 'pressure', 0, ev.pressure);
        if (mpe) out.push({ mpe });
      } else if (ev.type === 'cc') {
        const mpe = this.mpe.event(ev.channel, 'cc', ev.controller, ev.value);
        if (mpe) out.push({ mpe });
      }
    }
    return out;
  }
}
