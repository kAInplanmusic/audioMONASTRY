/**
 * audioMONASTRY · Stem-Export aus dem kanalgetrennten Abgriff (TODO J5)
 * =====================================================================
 * Verbindet `StemCaptureRing` (sampleguenau ausgerichtete V2-Kanäle nach dem
 * Kanalzug) mit `buildStemPackage`. Reine Funktion; die UI ruft sie nur für
 * den Halter von recordMONK auf.
 *
 * Format: dieselbe Wahl wie der recordMONK-Download (`record.exportFormat`).
 * 16/24 Bit (TPDF-Dither) und 32 Bit Float gehen direkt. Bei FLAC entsteht das
 * Paket (und der Bibliothekseintrag auf dem Server) als verlustfreies 24-Bit-WAV;
 * erst der Download auf Klick kodiert jede Stem-Datei über dieselbe Server-Route
 * `POST /api/record/export-flac` (`stemDownloadFiles`).
 *
 * Dazu: MIDI (SMF Typ 1, Tempo-Spur + aufgezeichnete Eingaben je Kanal aus dem
 * Capture-Log) und die Tempo-Map im JSON-Manifest.
 */
import { SOURCE_CHANNEL_NUMBERS, type SourcePluginId } from '../../plugins/sourceChannels';
import { buildStemPackage, type StemInput, type StemPackage } from '../../utils/stemPackage';
import type { WavExportFormat } from '../../utils/wavEncode';
import type { StemCaptureData } from './stemCaptureRing';
import { buildSmf, type SmfNoteEvent } from '../../utils/smfWriter';
import { encodeFlacOnServer } from '../../utils/recordingDownload';
import type { StemPackageFile } from '../../utils/stemPackage';
import type { CaptureMidiEvent } from './eventCaptureLog';

export type StemRecordFormat = WavExportFormat | 'flac';

/** WAV-Format des Stem-Pakets zur Recorder-Formatwahl. */
export function stemWavFormat(format: StemRecordFormat): { format: WavExportFormat; substituted: boolean } {
  if (format === 'pcm16' || format === 'pcm24' || format === 'float32') return { format, substituted: false };
  return { format: 'pcm24', substituted: true };
}

/** Leitungen 1–8 sind Plugins, dahinter kommen die Titelkanäle des Pults. */
const DESK_FIRST = Object.keys(SOURCE_CHANNEL_NUMBERS).length;

/** Anzeigename je V2-Kanal (Index 0 = channel1) aus der einzigen Kanalnummernquelle. */
export function stemChannelName(index: number): string {
  const n = index + 1;
  if (n > DESK_FIRST) return `Pult Kanal ${n - DESK_FIRST}`;
  const plugin = (Object.keys(SOURCE_CHANNEL_NUMBERS) as SourcePluginId[]).find((id) => SOURCE_CHANNEL_NUMBERS[id] === n);
  return plugin ? `Kanal ${n} - ${plugin}MONK` : `Kanal ${n}`;
}

const isSilent = (ch: readonly Float32Array[]): boolean => ch.every((c) => c.every((v) => v === 0));

import { sanitizeTempoMap, tempoChangesInWindow, tempoSegments, type TempoChange } from '../audio/live/meter';

export interface StemExportInput {
  data: StemCaptureData & { sampleRate: number };
  format: StemRecordFormat;
  /** Nur der Halter von recordMONK darf exportieren. */
  isHolder: boolean;
  bpm?: number | null;
  timeSignature?: readonly [number, number] | null;
  baseName?: string;
  /** Digital stille Kanäle weglassen (Standard: ja). */
  skipSilent?: boolean;
  /** Aufgezeichnete Eingaben im Aufnahmefenster (AudioContext-Sekunden) → MIDI (inkl. Note-Off/CC/Pitchbend). */
  events?: readonly CaptureMidiEvent[];
  /** TODO 2.6 I4: Tempo-Map des Projekts (Session); leer = konstantes Tempo. */
  tempoMap?: readonly TempoChange[] | null;
  /** TODO 2.6 I4: Takt 1 (Transport-Start) in derselben Uhr wie `data.startFrame / sampleRate`. */
  transportStartSec?: number | null;
}

export interface StemExportResult {
  pkg: StemPackage;
  /** FLAC gewählt: Paket/Bibliothek als 24-Bit-WAV, Download wird über den Server zu FLAC. */
  flacOnDownload: boolean;
  /** Anzahl MIDI-Noten in der .mid-Datei (0 = nur Tempo-Spur). */
  midiNotes: number;
}

/** Capture-Events → SMF-Events relativ zum Aufnahmestart (Note-Off/CC/Pitchbend inklusive). */
export function stemMidiEvents(events: readonly CaptureMidiEvent[], startSec: number, endSec: number): SmfNoteEvent[] {
  const out: SmfNoteEvent[] = [];
  for (const e of events) {
    if (!(e.time >= startSec && e.time <= endSec)) continue;
    const time = e.time - startSec;
    if ('value' in e) {
      out.push({ time, track: e.track, type: e.kind, note: e.note, velocity: 0, value: e.value });
      continue;
    }
    if (e.kind === 'sequence') {
      // Eigene Spur je Muster-Reihe, getrennt von live gespielten Noten desselben Kanals.
      out.push({ time, track: `Sequencer ${e.track.replace('channel', '')}`, note: e.note, velocity: e.velocity, drum: e.drum });
      continue;
    }
    const drum = e.kind === 'drum-pad' || e.kind === 'drum-step' || e.note < 0;
    out.push({ time, track: e.track, note: e.note, velocity: e.velocity, drum });
  }
  return out;
}

/** So lange nach einem Step muss der Kanal hörbar werden (Vorlauf im Sample eingerechnet). */
const STEP_AUDIBLE_SECONDS = 0.25;
/** −100 dBFS. */
const STEP_AUDIBLE_LEVEL = 1e-5;

/**
 * Lässt Sequencer-Steps weg, deren Kanal im Mitschnitt stumm blieb (Fader auf
 * null, MUTE, fremdes SOLO). Kanäle, die nicht mitgeschnitten wurden, bleiben.
 */
export function audibleSequenceEvents(events: readonly CaptureMidiEvent[], data: StemCaptureData & { sampleRate: number }): CaptureMidiEvent[] {
  const start = data.startFrame / data.sampleRate;
  const span = Math.round(STEP_AUDIBLE_SECONDS * data.sampleRate);
  return events.filter((e) => {
    if (e.kind !== 'sequence') return true;
    const source = Number((e.output ?? e.track).replace('channel', '')) - 1;
    const i = data.sourceChannels ? data.sourceChannels.indexOf(source) : source;
    const pcm = data.channels[i];
    if (!pcm) return true;
    const from = Math.max(0, Math.round((e.time - start) * data.sampleRate));
    return pcm.some((ch) => {
      const end = Math.min(ch.length, from + span);
      for (let k = from; k < end; k++) if (Math.abs(ch[k]) > STEP_AUDIBLE_LEVEL) return true;
      return false;
    });
  });
}

/** Anzahl der Noten (Note-On/Pads) unter den SMF-Events. */
export function smfNoteCount(events: readonly SmfNoteEvent[]): number {
  let n = 0;
  for (const e of events) if ((e.type ?? 'note-on') === 'note-on') n++;
  return n;
}

/** Baut das Stem-Paket; `null`, wenn kein Halter oder nichts aufgenommen wurde. */
export function buildStemExport(input: StemExportInput): StemExportResult | null {
  if (!input.isHolder) return null;
  const { data } = input;
  if (!(data.frames > 0) || !(data.sampleRate > 0)) return null;
  const stems: StemInput[] = [];
  data.channels.forEach((ch, i) => {
    if (input.skipSilent !== false && isSilent(ch)) return;
    stems.push({ name: stemChannelName(data.sourceChannels?.[i] ?? i), channels: ch, startFrame: data.startFrame });
  });
  if (stems.length === 0) return null;
  const wav = stemWavFormat(input.format);
  const bpm = input.bpm ?? null;
  // TODO 2.6 I4: Wechsel im Aufnahmefenster, nur mit bekanntem Takt-1-Anker.
  const map = sanitizeTempoMap(input.tempoMap ?? []);
  const startSecW = data.startFrame / data.sampleRate;
  const ts = input.timeSignature;
  const tempoChanges = map.length > 0 && typeof bpm === 'number' && bpm > 0 && typeof input.transportStartSec === 'number' && Number.isFinite(input.transportStartSec)
    ? tempoChangesInWindow(tempoSegments(map, bpm, ts ? { numerator: ts[0], denominator: ts[1] } : '4/4'), input.transportStartSec, startSecW, startSecW + data.frames / data.sampleRate)
    : null;
  const pkg = buildStemPackage({
    tempoChanges,
    projectTempoMap: map.length > 0 ? map : null,
    stems,
    sampleRate: data.sampleRate,
    format: wav.format,
    bpm,
    timeSignature: input.timeSignature ?? null,
    baseName: input.baseName,
  });
  // MIDI + Tempo-Spur (SMF Typ 1), sobald ein Tempo bekannt ist.
  let midiNotes = 0;
  if (pkg.manifest.bpm !== null) {
    const startSec = data.startFrame / data.sampleRate;
    const midi = stemMidiEvents(audibleSequenceEvents(input.events ?? [], data), startSec, startSec + data.frames / data.sampleRate);
    midiNotes = smfNoteCount(midi);
    const json = pkg.files.findIndex((f) => f.fileName.endsWith('.json'));
    const base = json >= 0 ? pkg.files[json].fileName.replace(/\.json$/, '') : 'audioMONASTRY-stems';
    const smf = buildSmf({ bpm: pkg.manifest.bpm, timeSignature: pkg.manifest.timeSignature, events: midi, tempoChanges, endTime: data.frames / data.sampleRate });
    pkg.files.push({ fileName: `${base}.mid`, blob: new Blob([smf], { type: 'audio/midi' }) });
  }
  return { pkg, flacOnDownload: wav.substituted, midiNotes };
}

/**
 * Dateien für den Download (nur auf Klick): bei FLAC jede Stem-WAV über die
 * Server-Route kodieren; JSON/MIDI bleiben unverändert.
 */
export async function stemDownloadFiles(
  pkg: StemPackage,
  format: StemRecordFormat,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<StemPackageFile[]> {
  if (format !== 'flac') return pkg.files;
  const out: StemPackageFile[] = [];
  for (const f of pkg.files) {
    if (!f.fileName.endsWith('.wav')) { out.push(f); continue; }
    const name = f.fileName.replace(/\.wav$/, '');
    out.push({ fileName: `${name}.flac`, blob: await encodeFlacOnServer(f.blob, name, fetchFn) });
  }
  return out;
}
