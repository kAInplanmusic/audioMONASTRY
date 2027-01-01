/**
 * MPE vollständig (MIDI Polyphonic Expression).
 * Manager-Kanal setzt über RPN 6 die Anzahl der Member-Kanäle.
 * Unten: Manager 1, Member 2 aufwärts. Oben: Manager 16, Member 15 abwärts.
 * Pro Note: Pitchbend, Pressure, Timbre (CC 74).
 */

export const MPE_CONFIG_RPN = 6;
export const MPE_TIMBRE_CC = 74;

export interface MpeNote {
  zone: 'lower' | 'upper';
  channel: number;
  note: number;
  velocity: number;
  on: boolean;
  pitch: number;
  pressure: number;
  timbre: number;
}

interface Member {
  pitch: number;
  pressure: number;
  timbre: number;
  notes: Map<number, number>;
}

export class MpeZone {
  members = 0;
  private state = new Map<number, Member>();

  configure(memberCount: number): void {
    this.members = Math.max(0, Math.min(15, memberCount));
  }

  isMember(channel: number, upper: boolean): boolean {
    if (this.members <= 0) return false;
    return upper ? channel >= 16 - this.members && channel <= 15 : channel >= 2 && channel <= 1 + this.members;
  }

  apply(channel: number, kind: 'noteOn' | 'noteOff' | 'pitch' | 'pressure' | 'timbre', note: number, value: number, upper: boolean): MpeNote | null {
    if (!this.isMember(channel, upper)) return null;
    const m = this.state.get(channel) ?? { pitch: 8192, pressure: 0, timbre: 0, notes: new Map() };
    this.state.set(channel, m);
    if (kind === 'pitch') m.pitch = value;
    else if (kind === 'pressure') m.pressure = value;
    else if (kind === 'timbre') m.timbre = value;
    else if (kind === 'noteOn') m.notes.set(note, value);
    else m.notes.delete(note);
    const active = kind === 'noteOff' ? note : (m.notes.keys().next().value ?? note);
    return {
      zone: upper ? 'upper' : 'lower',
      channel,
      note: active,
      velocity: m.notes.get(active) ?? 0,
      on: kind !== 'noteOff' && m.notes.has(active),
      pitch: m.pitch,
      pressure: m.pressure,
      timbre: m.timbre,
    };
  }
}

export class MpeEngine {
  lower = new MpeZone();
  upper = new MpeZone();

  /** RPN 6 auf Kanal 1 oder 16 setzt die Zone. */
  config(channel: number, rpn: number, value: number): boolean {
    if (rpn !== MPE_CONFIG_RPN) return false;
    if (channel === 1) { this.lower.configure(value); return true; }
    if (channel === 16) { this.upper.configure(value); return true; }
    return false;
  }

  event(channel: number, kind: 'noteOn' | 'noteOff' | 'pitch' | 'pressure' | 'timbre' | 'cc', note: number, value: number): MpeNote | null {
    const kind2 = kind === 'cc' && note === MPE_TIMBRE_CC ? 'timbre' : kind;
    if (kind2 === 'cc') return null;
    if (this.lower.isMember(channel, false)) return this.lower.apply(channel, kind2, note, value, false);
    if (this.upper.isMember(channel, true)) return this.upper.apply(channel, kind2, note, value, true);
    return null;
  }
}
