/**
 * MIDI-Implementierung von audioMONASTRY.
 * Ein Eingang: Bytes rein, vollständige Events raus.
 * Ein Ausgang: die Nachrichten, die wir senden.
 */
import { MidiStreamParser, midiEventToControlMessage, type ParsedMidiEvent } from '../hardware/midiCodec';
import { controlMessageToEvent, nowMs } from '../hardware/controlEvent';
import type { ControlEvent } from '../interfaces';
import { MidiInterpreter } from './interpret';
import { identityLabel, parseIdentity } from './sysex';
import { identityRequest } from './sysex';

export interface MidiIn {
  events: ParsedMidiEvent[];
  controls: ControlEvent[];
  identity: string | null;
}

export class MidiImplementation {
  private parser = new MidiStreamParser();
  private interpret = new MidiInterpreter();
  identity: string | null = null;

  receive(data: ArrayLike<number>, deviceId = 'midi'): MidiIn {
    const events = this.parser.push(data);
    const extra = this.interpret.push(events);
    const controls = events.map((ev) => controlMessageToEvent(midiEventToControlMessage(ev), deviceId, 'midi'));
    for (const item of extra) {
      if (item.sysex) {
        const id = parseIdentity(item.sysex.frame);
        if (id) this.identity = identityLabel(id);
        controls.push({
          sourceDevice: deviceId, sourceProtocol: 'midi', channel: 0,
          parameter: item.sysex.frame.command, value: item.sysex.frame.payload[0] ?? 0,
          resolution: 127, messageType: 'sysex', timestamp: nowMs(), address: item.sysex.address,
        });
      }
      if (item.mpe) {
        const n = item.mpe;
        controls.push({
          sourceDevice: deviceId, sourceProtocol: 'midi', channel: n.channel, parameter: n.note,
          value: n.pitch, resolution: 16383, messageType: 'pitch', timestamp: nowMs(),
          address: `mpe:${n.zone}:${n.note}`,
        });
      }
    }
    return { events, controls, identity: this.identity };
  }

  /** Fragt das Gerät, wer es ist. */
  whoAreYou(): number[] {
    return identityRequest();
  }
}

/** Was wir empfangen und was wir senden. */
export const MIDI_CHART = {
  receive: ['Note', 'CC', 'CC 14-Bit', 'Channel Mode', 'NRPN', 'RPN', 'Pitchbend', 'Aftertouch', 'MPE', 'SysEx', 'Identity', 'Clock', 'Start', 'Stop'],
  send: ['Note', 'CC', 'NRPN', 'RPN', 'Pitchbend', 'Clock', 'Start', 'Stop', 'Continue', 'Song Position', 'Identity Request', 'LED', 'Motorfader'],
} as const;
