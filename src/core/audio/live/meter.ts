/**
 * TODO 2.6 I3: Taktmathematik aus der Projekt-Taktart (`desk.timeSig`).
 *
 * Einzige Stelle für „wie lang ist ein Takt“. BPM zählt immer Viertel pro
 * Minute; x/8 zählt Achtel (= halbe Viertel). Rein, ohne Plattform-APIs,
 * worklet-tauglich. Ungültige Werte → 4/4 (über `timeSignatureParts`).
 * Bei 4/4 liefern alle Helfer exakt die bisherigen 4/4-Werte.
 */
import { clickGroupSize, sanitizeTimeSignature, timeSignatureParts, type TimeSignature } from './V2Metronome';

/** Viertel je gezählter Einheit: x/4 → 1, x/8 → 0,5. */
export function beatUnitQuarters(timeSignature: unknown): number {
  return timeSignatureParts(timeSignature).denominator === 8 ? 0.5 : 1;
}

/** Taktlänge in Vierteln (BPM-Schlägen): 4/4 → 4, 3/4 → 3, 6/8 → 3, 7/8 → 3,5. */
export function barLengthBeats(timeSignature: unknown): number {
  return timeSignatureParts(timeSignature).numerator * beatUnitQuarters(timeSignature);
}

/** Taktlänge in 16teln: 4/4 → 16, 3/4 → 12, 6/8 → 12, 7/8 → 14, 5/4 → 20. */
export function barLengthSixteenths(timeSignature: unknown): number {
  return barLengthBeats(timeSignature) * 4;
}

/** 16tel je gezählter Einheit: x/4 → 4, x/8 → 2. */
function sixteenthsPerCount(timeSignature: unknown): number {
  return beatUnitQuarters(timeSignature) * 4;
}

/** Taktlänge in Sekunden (ungültiges BPM → 120). */
export function barSecondsAt(bpm: number, timeSignature: unknown): number {
  const b = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  return (60 / b) * barLengthBeats(timeSignature);
}

/**
 * 16tel-Position → Takt/Zählzeit (1-basiert). Zählzeit in der Einheit der
 * Taktart (x/8: Achtel), Bruchteile für Zwischenpositionen.
 */
export function stepToBarCount(step: number, timeSignature: unknown): { bar: number; beat: number } {
  const s = Math.max(0, step);
  const spb = barLengthSixteenths(timeSignature);
  return { bar: Math.floor(s / spb) + 1, beat: (s % spb) / sixteenthsPerCount(timeSignature) + 1 };
}

/**
 * SMF-Metaereignis 0x58, Byte „MIDI-Clocks je Metronomklick“: 24 je Viertel;
 * x/8 klickt Achtel (12), zusammengesetztes 6/8 die punktierte Viertel (36),
 * gleiche Gruppierung wie `clickGroupSize` im Metronom.
 */
export function smfClocksPerClick(timeSignature: unknown): number {
  return 24 * beatUnitQuarters(timeSignature) * clickGroupSize(timeSignature);
}

/** `[Zähler, Nenner]` für Exportformate (SMF, Stem-Manifest). */
export function timeSignatureTuple(timeSignature: unknown): [number, number] {
  const p = timeSignatureParts(timeSignature);
  return [p.numerator, p.denominator];
}

// ---------------------------------------------------------------------------
// TODO 2.6 I4: Tempo-Map (Tempo- und Taktartwechsel an Taktpositionen).
//
// Gespeichert im mixerMONK-Stand (`desk.tempoMap`, nur der Halter schreibt).
// Ein Eintrag gilt ab dem Anfang seines Takts (1-basiert, ≥ 2); Takt 1 hat
// immer Projekt-BPM und `desk.timeSig`. Taktlängen sind ganze 16tel (16, 12,
// 12, 20, 14), jeder Wechsel liegt damit exakt auf einer 16tel-Grenze des
// Transports. Leere Map = bisheriges Verhalten (konstantes Tempo, eine Taktart).
// ---------------------------------------------------------------------------

export interface TempoChange {
  /** 1-basierter Takt, ab dessen Anfang der Wechsel gilt (≥ 2). */
  bar: number;
  bpm: number;
  timeSig: TimeSignature;
}

/** Feste Tabellengröße im Audio-Thread (vorallokiert). */
export const MAX_TEMPO_CHANGES = 32;
export const TEMPO_MAP_MAX_BAR = 9999;
const clampBpm = (v: number): number => Math.min(300, Math.max(30, v));

/** Ungültige Einträge fallen weg; sortiert, je Takt der letzte Eintrag, höchstens 32. */
export function sanitizeTempoMap(raw: unknown): TempoChange[] {
  if (!Array.isArray(raw)) return [];
  const byBar = new Map<number, TempoChange>();
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const r = e as { bar?: unknown; bpm?: unknown; timeSig?: unknown };
    if (typeof r.bar !== 'number' || !Number.isInteger(r.bar) || r.bar < 2 || r.bar > TEMPO_MAP_MAX_BAR) continue;
    if (typeof r.bpm !== 'number' || !Number.isFinite(r.bpm)) continue;
    byBar.set(r.bar, { bar: r.bar, bpm: clampBpm(r.bpm), timeSig: sanitizeTimeSignature(r.timeSig) });
  }
  return [...byBar.values()].sort((a, b) => a.bar - b.bar).slice(0, MAX_TEMPO_CHANGES);
}

export interface TempoSegment {
  bar: number;
  /** Absolute 16tel-Position des Segmentanfangs (Transport-Step 0 = Takt 1). */
  startSixteenth: number;
  /** Sekunden ab Takt 1 bis zum Segmentanfang. */
  startSeconds: number;
  bpm: number;
  timeSig: TimeSignature;
}

const secondsPerSixteenth = (bpm: number): number => 15 / clampBpm(Number.isFinite(bpm) && bpm > 0 ? bpm : 120);

/** Segmente ab Takt 1 (Segment 0 = Projekt-BPM/-Taktart). */
export function tempoSegments(map: readonly TempoChange[] | null | undefined, baseBpm: number, baseTimeSig: unknown): TempoSegment[] {
  const segs: TempoSegment[] = [{ bar: 1, startSixteenth: 0, startSeconds: 0, bpm: Number.isFinite(baseBpm) && baseBpm > 0 ? baseBpm : 120, timeSig: sanitizeTimeSignature(baseTimeSig) }];
  for (const c of sanitizeTempoMap(map ?? [])) {
    const prev = segs[segs.length - 1];
    const len16 = (c.bar - prev.bar) * barLengthSixteenths(prev.timeSig);
    segs.push({
      bar: c.bar,
      startSixteenth: prev.startSixteenth + len16,
      startSeconds: prev.startSeconds + len16 * secondsPerSixteenth(prev.bpm),
      bpm: c.bpm,
      timeSig: c.timeSig,
    });
  }
  return segs;
}

function segmentAtSixteenth(pos: number, segs: readonly TempoSegment[]): TempoSegment {
  let s = segs[0];
  for (let i = 1; i < segs.length && segs[i].startSixteenth <= pos; i++) s = segs[i];
  return s;
}

/** Absolute 16tel-Position des Anfangs von Takt `bar` (1-basiert). */
export function barStartSixteenth(bar: number, segs: readonly TempoSegment[]): number {
  const b = Math.max(1, Math.floor(bar));
  let s = segs[0];
  for (let i = 1; i < segs.length && segs[i].bar <= b; i++) s = segs[i];
  return s.startSixteenth + (b - s.bar) * barLengthSixteenths(s.timeSig);
}

/**
 * Nächste Grenze eines Rasters aus `bars` Takten (ab Takt 1 gezählt) strikt
 * nach der Position `pos` (16tel). Auf einer Grenze gilt die folgende.
 */
export function nextBarsBoundary(pos: number, bars: number, segs: readonly TempoSegment[]): number {
  const n = Math.max(1, Math.round(bars));
  const done = sixteenthToBarCount(Math.max(0, pos) + 1e-6, segs).bar - 1;
  return barStartSixteenth((Math.floor(done / n) + 1) * n + 1, segs);
}

export function sixteenthToSeconds(pos: number, segs: readonly TempoSegment[]): number {
  const s = segmentAtSixteenth(pos, segs);
  return s.startSeconds + (pos - s.startSixteenth) * secondsPerSixteenth(s.bpm);
}

export function secondsToSixteenth(sec: number, segs: readonly TempoSegment[]): number {
  let s = segs[0];
  for (let i = 1; i < segs.length && segs[i].startSeconds <= sec; i++) s = segs[i];
  return s.startSixteenth + (sec - s.startSeconds) / secondsPerSixteenth(s.bpm);
}

/** Sekunden ab Takt 1 bis zum Anfang von Takt `bar`. */
export function barStartSeconds(bar: number, segs: readonly TempoSegment[]): number {
  return sixteenthToSeconds(barStartSixteenth(bar, segs), segs);
}

/** 16tel-Position → Takt/Zählzeit über die Map (ohne Wechsel = `stepToBarCount`). */
export function sixteenthToBarCount(pos: number, segs: readonly TempoSegment[]): { bar: number; beat: number } {
  const p = Math.max(0, pos);
  const s = segmentAtSixteenth(p, segs);
  const r = stepToBarCount(p - s.startSixteenth, s.timeSig);
  return { bar: r.bar + s.bar - 1, beat: r.beat };
}

/** Sekunden ab Takt 1 → Takt/Zählzeit (ganzzahlig, 1-basiert) mit gültigem Tempo/Taktart. */
export function positionAtSeconds(sec: number, segs: readonly TempoSegment[]): { bar: number; beat: number; bpm: number; timeSig: TimeSignature } {
  const pos = secondsToSixteenth(Math.max(0, sec), segs);
  const s = segmentAtSixteenth(pos + 1e-9, segs);
  const r = sixteenthToBarCount(pos + 1e-9, segs);
  return { bar: r.bar, beat: Math.floor(r.beat), bpm: s.bpm, timeSig: s.timeSig };
}

/**
 * Nachricht für den Audio-Thread (`tempo-map`): nur die Wechsel (Segment 0
 * folgt live dem Transport-BPM). Der Prozessor kopiert sie im Message-Handler
 * in vorallokierte Tabellen; `process()` allokiert nichts.
 */
export function tempoMapMessage(map: readonly TempoChange[] | null | undefined, baseTimeSig: unknown): {
  type: 'tempo-map'; tempoCount: number; tempoStarts: number[]; tempoBpms: number[]; tempoNums: number[]; tempoDens: number[];
} {
  const segs = tempoSegments(map, 120, baseTimeSig).slice(1);
  return {
    type: 'tempo-map',
    tempoCount: segs.length,
    tempoStarts: segs.map((s) => s.startSixteenth),
    tempoBpms: segs.map((s) => s.bpm),
    tempoNums: segs.map((s) => timeSignatureParts(s.timeSig).numerator),
    tempoDens: segs.map((s) => timeSignatureParts(s.timeSig).denominator),
  };
}

/**
 * Tempo-/Taktartwechsel in einem Exportfenster (Sekunden in derselben Uhr wie
 * `transportStartSec` = Takt 1). Erster Eintrag: zum Fensteranfang gültiges
 * Tempo bei Zeit 0; danach jeder Wechsel innerhalb des Fensters, Zeit relativ
 * zum Fensteranfang.
 */
export function tempoChangesInWindow(
  segs: readonly TempoSegment[], transportStartSec: number, windowStartSec: number, windowEndSec: number,
): { time: number; bpm: number; timeSignature: [number, number] }[] {
  const rel = windowStartSec - transportStartSec;
  let first = segs[0];
  for (let i = 1; i < segs.length && segs[i].startSeconds <= rel; i++) first = segs[i];
  const out = [{ time: 0, bpm: first.bpm, timeSignature: timeSignatureTuple(first.timeSig) }];
  for (const s of segs) {
    const t = s.startSeconds - rel;
    if (s.startSeconds > rel && t < windowEndSec - windowStartSec) out.push({ time: t, bpm: s.bpm, timeSignature: timeSignatureTuple(s.timeSig) });
  }
  return out;
}

/**
 * TODO 2.6 I4-Rest: Tempo/Taktart an einer Transportzeit (Sekunden ab Takt 1)
 * plus Sekunden seit Beginn des gültigen Segments (Segmente beginnen immer auf
 * einer Takt-Eins – Phase innerhalb des Takts bleibt damit exakt).
 */
export function tempoAtSeconds(sec: number, segs: readonly TempoSegment[]): { bpm: number; timeSig: TimeSignature; segmentSeconds: number; segmentBar: number } {
  const t = Math.max(0, Number.isFinite(sec) ? sec : 0);
  let s = segs[0];
  for (let i = 1; i < segs.length && segs[i].startSeconds <= t + 1e-9; i++) s = segs[i];
  return { bpm: s.bpm, timeSig: s.timeSig, segmentSeconds: Math.max(0, t - s.startSeconds), segmentBar: s.bar };
}

/** Tempo/Taktart, die für Takt `bar` (1-basiert) gilt. */
export function tempoAtBar(bar: number, segs: readonly TempoSegment[]): { bpm: number; timeSig: TimeSignature } {
  const b = Math.max(1, Math.floor(Number.isFinite(bar) ? bar : 1));
  let s = segs[0];
  for (let i = 1; i < segs.length && segs[i].bar <= b; i++) s = segs[i];
  return { bpm: s.bpm, timeSig: s.timeSig };
}

/**
 * Dauer (Sekunden) von `bars` ganzen Takten ab dem Takt, der zur Transportzeit
 * `sec` beginnt bzw. läuft (über die Map integriert, Taktart je Takt).
 */
export function barsDurationFrom(sec: number, bars: number, segs: readonly TempoSegment[]): number {
  const pos = secondsToSixteenth(Math.max(0, sec), segs);
  const bar = sixteenthToBarCount(pos + 1e-6, segs).bar;
  const n = Math.max(0, Math.round(bars));
  return barStartSeconds(bar + n, segs) - barStartSeconds(bar, segs);
}

/**
 * Zukünftige Tempowechsel als Zeitplan in Kontextzeit: `transportStartSec` =
 * Takt 1, ab `nowSec`. Für Main-Thread-Transporte, die Tempo zeitgenau setzen.
 */
export function tempoScheduleFrom(segs: readonly TempoSegment[], transportStartSec: number, nowSec: number): { atSec: number; bpm: number; timeSig: TimeSignature }[] {
  const out: { atSec: number; bpm: number; timeSig: TimeSignature }[] = [];
  for (const s of segs) {
    const at = transportStartSec + s.startSeconds;
    if (at > nowSec) out.push({ atSec: at, bpm: s.bpm, timeSig: s.timeSig });
  }
  return out;
}

/**
 * TODO J5: Zeitachse aus Tempowechseln in Sekunden (z. B. `tempoChangesInWindow`,
 * erster Eintrag bei 0) als Segmente für `secondsToSixteenth`. Exportfenster
 * beginnen nicht zwingend auf einer Takt-Eins; `bar` ist hier nur die laufende
 * Abschnittsnummer. Einzige Rechnung Sekunden → 16tel für SMF und Manifest.
 */
export function tempoSegmentsFromTimes(
  changes: readonly { time: number; bpm: number; timeSignature: readonly [number, number] }[],
): TempoSegment[] {
  const segs: TempoSegment[] = [];
  for (const c of changes) {
    const timeSig = sanitizeTimeSignature(`${c.timeSignature[0]}/${c.timeSignature[1]}`);
    const startSixteenth = segs.length === 0 ? 0 : secondsToSixteenth(c.time, segs);
    segs.push({ bar: segs.length + 1, startSixteenth, startSeconds: segs.length === 0 ? 0 : c.time, bpm: c.bpm, timeSig });
  }
  return segs;
}

/** SMF-Ticks (PPQ `ppq`) zur Zeit `sec` über die Segmente – dieselbe Rechnung wie der Transport. */
export function secondsToTicks(sec: number, segs: readonly TempoSegment[], ppq: number): number {
  return Math.round(secondsToSixteenth(sec, segs) * (ppq / 4));
}
