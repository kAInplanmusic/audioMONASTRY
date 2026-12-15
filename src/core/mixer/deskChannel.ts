/**
 * audioMONASTRY · mixerMONK-Kanalzug als reine Funktion (TODO 2.1)
 * =================================================================
 * Eine Rechnung für beide Abnehmer des Pult-Stands (`desk` in den Session-Settings):
 * den lokalen Monitor (`MixerDesk.pushChannel` → audioEngine/V2-Graph) und den
 * Backend-Main (`server/backendMainProcessorControl.ts` → `backendMainProcessors.ts`).
 * Ohne Importe, damit Server und Client dieselbe Datei nutzen.
 */

export type DeskXf = 'A' | 'T' | 'B';

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const num = (v: unknown, fallback: number): number => typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Crossfader-Anteil je Seite: weich = gleiche Leistung, hart = Schnitt; THRU = 1. */
export function deskXfGain(side: unknown, xfd: unknown, curve: unknown): number {
  if (side !== 'A' && side !== 'B') return 1;
  const x = clamp(num(xfd, 0.5), 0, 1);
  const v = side === 'A' ? 1 - x : x;
  return curve === 'cut' ? (v > 0.02 ? 1 : 0) : Math.sin((v * Math.PI) / 2);
}

/**
 * Wirksamer linearer Kanal-Gain (0..1,5): Fader · Trim · Crossfader, Mute/Solo.
 * `stopped` (Deck gestoppt) gilt nur lokal; der Backend-Main bekommt dann ohnehin kein Signal.
 */
export function deskChannelGain(desk: unknown, index: number, stopped = false): number {
  const d = rec(desk);
  const channels = Array.isArray(d.channels) ? d.channels.map(rec) : [];
  const c = channels[index] ?? {};
  const soloOn = channels.some(x => x.solo === true);
  if (c.mute === true || stopped || (soloOn && c.solo !== true)) return 0;
  return Math.min(1.5, Math.max(0, num(c.fader, 0.75)) * Math.pow(10, num(c.trim, 0) / 20) * deskXfGain(c.xf, d.xfd, d.curve));
}

/** Werte eines Kanalzugs, wie Monitor und Backend-Main sie erhalten. */
export interface DeskChannelValues {
  gain: number;
  pan: number;
  filter: number;
  /** Pult-Send 0..1 (post-fader); Makro 2 skaliert ihn an beiden Enden. */
  send: number;
  /** Nur Monitor (PFL/Kopfhörer); nie im Main. */
  cue: boolean;
  /** Kanal-EQ Hi/Mid/Low in dB – heute ohne hörbaren Pfad (TODO 2.1, Betreiberfrage). */
  hi: number; mid: number; low: number;
}

export function deskChannelValues(desk: unknown, index: number, stopped = false): DeskChannelValues {
  const d = rec(desk);
  const c = rec(Array.isArray(d.channels) ? d.channels[index] : undefined);
  return {
    gain: deskChannelGain(desk, index, stopped),
    pan: clamp(num(c.pan, 0), -1, 1),
    filter: clamp(num(c.filter, 0), -1, 1),
    send: clamp(num(c.send, 0), 0, 1),
    cue: c.cue === true,
    hi: num(c.hi, 0), mid: num(c.mid, 0), low: num(c.low, 0),
  };
}
