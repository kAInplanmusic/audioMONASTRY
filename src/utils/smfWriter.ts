/**
 * audioMONASTRY · Standard-MIDI-Datei Typ 1 (TODO J5: MIDI + Tempo-Map zum Stem-Paket)
 * ==================================================================================
 * Spur 0 = Tempo-Map (Tempo + Taktart), danach eine Spur je Quellkanal mit den
 * aufgezeichneten Eingaben (`EventCaptureLog`: Noten/Pads). Reine Funktion.
 *
 * Notenlängen (TODO J3/J5): ein Note-On endet am nächsten passenden Note-Off
 * derselben Spur (gleiche Note, oder Note-Off ohne Note = alle gehaltenen) bzw.
 * an einem erneuten Note-On derselben Note. Enthält eine Spur im Fenster gar
 * kein Note-Off (Quelle liefert keines), bekommt jede Note wie bisher eine
 * Sechzehntel. Gibt es Note-Offs, wird eine bis zum Fensterende (`endTime`)
 * hängende Note dort geschlossen. Drums/Pads (note < 0 oder `drum`) bleiben
 * Sechzehntel als GM-Drum (36) auf MIDI-Kanal 10. CC (0xB0) und Pitchbend
 * (0xE0) gehen auf Kanal 1 der Spur.
 */
import { smfClocksPerClick } from '../core/audio/live/meter';

export const SMF_PPQ = 480;

export interface SmfNoteEvent {
  /** Zeit in Sekunden relativ zum Aufnahmestart (>= 0). */
  time: number;
  /** Spurname (z. B. Quellkanal). */
  track: string;
  /**
   * Ereignistyp; fehlt = `note-on` (bisheriges Verhalten). `note-off`: `note`
   * < 0 löst alle gehaltenen Noten der Spur. `cc`: `note` = Controller,
   * `value` 0..127. `pitchbend`: `value` 0..16383.
   */
  type?: 'note-on' | 'note-off' | 'cc' | 'pitchbend';
  /** MIDI-Note; < 0 = Pad ohne Tonhöhe. */
  note: number;
  /** 0..1 */
  velocity: number;
  /** Drum-Event (Kanal 10). */
  drum?: boolean;
  /** Wert für `cc`/`pitchbend`. */
  value?: number;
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
  /** Fensterende in Sekunden (wie `time`): hier werden hängende Noten geschlossen. */
  endTime?: number | null;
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
    const hasNoteOff = list.some((e) => e.type === 'note-off');
    const endTick = typeof input.endTime === 'number' && Number.isFinite(input.endTime) && input.endTime >= 0
      ? toTick(input.endTime)
      : null;
    // Gehaltene Noten dieser Spur: MIDI-Note → Tick des Note-On.
    const open = new Map<number, number>();
    const close = (note: number, tick: number, onTick: number): void => {
      msgs.push({ tick: Math.max(onTick + 1, tick), order: 0, bytes: [0x80, note, 0] });
    };
    const sorted = list.slice().sort((a, b) => a.time - b.time
      || (a.type === 'note-off' ? 0 : 1) - (b.type === 'note-off' ? 0 : 1));
    for (const e of sorted) {
      const type = e.type ?? 'note-on';
      const tick = toTick(e.time);
      if (type === 'cc') {
        if (!(e.note >= 0 && e.note <= 127)) continue;
        const v = Math.max(0, Math.min(127, Math.round(e.value ?? 0)));
        msgs.push({ tick, order: 1, bytes: [0xb0, Math.round(e.note), v] });
        continue;
      }
      if (type === 'pitchbend') {
        const v = Math.max(0, Math.min(16383, Math.round(e.value ?? 8192)));
        msgs.push({ tick, order: 1, bytes: [0xe0, v & 0x7f, (v >> 7) & 0x7f] });
        continue;
      }
      if (type === 'note-off') {
        if (e.drum) continue;
        if (e.note < 0) {
          for (const [n, on] of open) close(n, tick, on);
          open.clear();
        } else {
          const n = Math.max(0, Math.min(127, Math.round(e.note)));
          const on = open.get(n);
          if (on !== undefined) { close(n, tick, on); open.delete(n); }
        }
        continue;
      }
      const drum = e.drum || e.note < 0;
      const ch = drum ? 9 : 0;
      const note = Math.max(0, Math.min(127, e.note < 0 ? 36 : Math.round(e.note)));
      const vel = Math.max(1, Math.min(127, Math.round(e.velocity * 127)));
      msgs.push({ tick, order: 2, bytes: [0x90 | ch, note, vel] });
      if (drum || !hasNoteOff) {
        msgs.push({ tick: tick + sixteenth, order: 0, bytes: [0x80 | ch, note, 0] });
        continue;
      }
      const prev = open.get(note);
      if (prev !== undefined) close(note, tick, prev);
      open.set(note, tick);
    }
    // Am Fensterende noch gehaltene Noten schließen (ohne Fensterende: eine Sechzehntel).
    for (const [n, on] of open) close(n, endTick ?? on + sixteenth, on);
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
