/**
 * audioMONASTRY · Standard-MIDI-Datei Typ 1 (TODO J5: MIDI + Tempo-Map zum Stem-Paket)
 * ==================================================================================
 * Spur 0 = Tempo-Map (Tempo + Taktart), danach eine Spur je Quellkanal mit den
 * aufgezeichneten Eingaben (`EventCaptureLog`: Noten/Pads). Reine Funktion.
 *
 * Grenze: der Capture-Log kennt nur Note-On (keine Note-Off/Längen). Jede Note
 * bekommt deshalb eine feste Länge von einer Sechzehntel; Pads ohne Tonhöhe
 * (note < 0) werden als GM-Drum (36) auf MIDI-Kanal 10 geschrieben.
 */
import { smfClocksPerClick } from '../core/audio/live/meter';

export const SMF_PPQ = 480;

export interface SmfNoteEvent {
  /** Zeit in Sekunden relativ zum Aufnahmestart (>= 0). */
  time: number;
  /** Spurname (z. B. Quellkanal). */
  track: string;
  /** MIDI-Note; < 0 = Pad ohne Tonhöhe. */
  note: number;
  /** 0..1 */
  velocity: number;
  /** Drum-Event (Kanal 10). */
  drum?: boolean;
}

export interface SmfInput {
  bpm: number;
  timeSignature?: readonly [number, number] | null;
  events?: readonly SmfNoteEvent[];
  /**
   * TODO 2.6 I4: Tempo-/Taktartwechsel (Zeit in Sekunden ab Dateianfang,
   * aufsteigend, erster bei 0) aus der Tempo-Map. Fehlt/leer → `bpm` und
   * `timeSignature` konstant (bisherige Datei, bytegleich).
   */
  tempoChanges?: readonly SmfTempoChange[] | null;
}

export interface SmfTempoChange {
  time: number;
  bpm: number;
  timeSignature: readonly [number, number];
}

interface TickSegment { time: number; tick: number; ticksPerSec: number }

/** Sekunden → Ticks über stückweise konstante Tempi. */
function tickAt(t: number, segs: readonly TickSegment[]): number {
  let s = segs[0];
  for (let i = 1; i < segs.length && segs[i].time <= t; i++) s = segs[i];
  return Math.round(s.tick + (t - s.time) * s.ticksPerSec);
}

const tempoMeta = (bpm: number): number[] => {
  const us = Math.round(60_000_000 / bpm);
  return [0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255];
};
const sigMeta = (num: number, den: number): number[] =>
  [0xff, 0x58, 4, num & 255, Math.max(0, Math.round(Math.log2(den))), smfClocksPerClick({ numerator: num, denominator: den }), 8];

function vlq(n: number): number[] {
  let v = Math.max(0, Math.floor(n));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) { bytes.unshift((v & 0x7f) | 0x80); v >>= 7; }
  return bytes;
}

function chunk(id: string, body: number[]): number[] {
  const len = body.length;
  return [...id].map((c) => c.charCodeAt(0)).concat([(len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255], body);
}

const textMeta = (type: number, text: string): number[] => {
  const b = Array.from(new TextEncoder().encode(text.slice(0, 120)));
  return [0, 0xff, type, ...vlq(b.length), ...b];
};

/** Baut eine SMF Typ 1 (immer mit Tempo-Spur, auch ohne Noten). */
export function buildSmf(input: SmfInput): Uint8Array {
  const bpm = Number.isFinite(input.bpm) && input.bpm > 0 ? input.bpm : 120;
  const [num, den] = input.timeSignature && input.timeSignature[0] > 0 && input.timeSignature[1] > 0 ? input.timeSignature : [4, 4];
  const usPerQuarter = Math.round(60_000_000 / bpm);
  const denPow = Math.max(0, Math.round(Math.log2(den)));
  const tempo: number[] = [
    ...textMeta(0x03, 'Tempo'),
    0, 0xff, 0x51, 3, (usPerQuarter >> 16) & 255, (usPerQuarter >> 8) & 255, usPerQuarter & 255,
    0, 0xff, 0x58, 4, num & 255, denPow, smfClocksPerClick({ numerator: num, denominator: den }), 8,
    0, 0xff, 0x2f, 0,
  ];
  const ticksPerSec = (SMF_PPQ * bpm) / 60;
  // TODO 2.6 I4: mehrere Tempo-/Taktart-Metaereignisse aus der Tempo-Map.
  const changes = (input.tempoChanges ?? []).filter((c) => Number.isFinite(c.time) && c.time >= 0 && Number.isFinite(c.bpm) && c.bpm > 0)
    .slice().sort((a, b) => a.time - b.time);
  let toTick = (t: number): number => Math.round(t * ticksPerSec);
  if (changes.length > 0) {
    if (changes[0].time > 0) changes.unshift({ time: 0, bpm, timeSignature: [num, den] });
    const segs: TickSegment[] = [];
    for (const c of changes) {
      const tick = segs.length ? tickAt(c.time, segs) : 0;
      segs.push({ time: c.time, tick, ticksPerSec: (SMF_PPQ * c.bpm) / 60 });
    }
    tempo.length = 0;
    tempo.push(...textMeta(0x03, 'Tempo'));
    let last = 0;
    let lastSig = '';
    changes.forEach((c, i) => {
      const tick = segs[i].tick;
      tempo.push(...vlq(tick - last), ...tempoMeta(c.bpm));
      last = tick;
      const [cn, cd] = c.timeSignature[0] > 0 && c.timeSignature[1] > 0 ? c.timeSignature : [num, den];
      if (`${cn}/${cd}` !== lastSig) { tempo.push(0, ...sigMeta(cn, cd)); lastSig = `${cn}/${cd}`; }
    });
    tempo.push(0, 0xff, 0x2f, 0);
    toTick = (t: number): number => tickAt(t, segs);
  }
  const sixteenth = SMF_PPQ / 4;
  const byTrack = new Map<string, SmfNoteEvent[]>();
  for (const e of input.events ?? []) {
    if (!(e.time >= 0) || !Number.isFinite(e.time)) continue;
    const list = byTrack.get(e.track) ?? [];
    list.push(e);
    byTrack.set(e.track, list);
  }
  const tracks: number[][] = [chunk('MTrk', tempo)];
  for (const [name, list] of byTrack) {
    const msgs: { tick: number; order: number; bytes: number[] }[] = [];
    for (const e of list) {
      const drum = e.drum || e.note < 0;
      const ch = drum ? 9 : 0;
      const note = Math.max(0, Math.min(127, e.note < 0 ? 36 : Math.round(e.note)));
      const vel = Math.max(1, Math.min(127, Math.round(e.velocity * 127)));
      const on = toTick(e.time);
      msgs.push({ tick: on, order: 1, bytes: [0x90 | ch, note, vel] });
      msgs.push({ tick: on + sixteenth, order: 0, bytes: [0x80 | ch, note, 0] });
    }
    msgs.sort((a, b) => a.tick - b.tick || a.order - b.order);
    const body: number[] = textMeta(0x03, name);
    let last = 0;
    for (const m of msgs) { body.push(...vlq(m.tick - last), ...m.bytes); last = m.tick; }
    body.push(0, 0xff, 0x2f, 0);
    tracks.push(chunk('MTrk', body));
  }
  const n = tracks.length;
  const header = chunk('MThd', [0, 1, (n >> 8) & 255, n & 255, (SMF_PPQ >> 8) & 255, SMF_PPQ & 255]);
  return Uint8Array.from(header.concat(...tracks));
}
