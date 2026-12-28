/**
 * recordMONK · Aufnahme herunterladen (STORE-P1-001, TODO J1 „Export ehrlich“)
 * ===========================================================================
 * Ausnahme „recordMONK-Aufnahmen" (AGENTS.md §2.2): nur per Nutzeraktion.
 * Das Audio kommt vom SERVER (Bibliothek / Session-Store), nie aus einer
 * Gerätekopie: der Take muss hochgeladen sein, gelesen wird mit
 * `cache: 'no-store'`.
 *
 * Formate: 16 Bit / 24 Bit (TPDF-Dither) / 32 Bit Float über `encodeWav()`,
 * sowie FLAC: der Browser hat keinen FLAC-Encoder, deshalb wird ein 24-Bit-WAV
 * an `POST /api/record/export-flac` geschickt (ffmpeg serverseitig, nichts wird
 * dort gespeichert). Hat der Server-Take bereits genau das Zielformat, läuft er
 * bit-identisch durch (kein erneutes Quantisieren). Andere WAV-Formate werden
 * im Browser selbst gelesen (keine Resampling-Gefahr durch decodeAudioData);
 * nur Nicht-WAV-Aufnahmen (WebM/Opus) gehen über `decode`.
 * Gespeichert wird über src/utils/userExport.ts (Nutzerwahl bzw. Download).
 */
import { encodeWav, type WavExportFormat } from './wavEncode';
import { FLAC_FILE_TYPE, saveBlobToUserFile, WAV_FILE_TYPE, type UserSaveResult } from './userExport';

export type RecordExportFormat = WavExportFormat | 'flac';
export const RECORD_EXPORT_FORMATS: ReadonlyArray<{ id: RecordExportFormat; label: string }> = [
  { id: 'pcm16', label: 'WAV 16 Bit · Dither' },
  { id: 'pcm24', label: 'WAV 24 Bit · Dither' },
  { id: 'float32', label: 'WAV 32 Bit Float' },
  { id: 'flac', label: 'FLAC (Server)' },
];
export const DEFAULT_RECORD_EXPORT_FORMAT: RecordExportFormat = 'pcm24';
export const RECORD_FLAC_ENDPOINT = '/api/record/export-flac';

export function isRecordExportFormat(v: unknown): v is RecordExportFormat {
  return RECORD_EXPORT_FORMATS.some((f) => f.id === v);
}

export class RecordingDownloadError extends Error {
  constructor(public readonly code: 'NOT_ON_SERVER' | 'FETCH_FAILED' | 'DECODE_FAILED' | 'FLAC_FAILED', message: string) {
    super(message);
    this.name = 'RecordingDownloadError';
  }
}

export interface RecordingDownloadDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  decode: (data: ArrayBuffer) => Promise<AudioBuffer>;
  save: (blob: Blob, fileName: string, format: RecordExportFormat) => Promise<UserSaveResult>;
  /** Der Server hat den Take abgelehnt (z. B. zu groß): dann ist die Kopie im Fenster die einzige. */
  allowLocal?: boolean;
}

/** Nur Server-Adressen sind Quelle für den Download (keine `blob:`/`data:`-Kopien). */
export function isServerAudioUrl(url: string | undefined | null): url is string {
  if (!url) return false;
  return !/^(blob|data|filesystem):/i.test(url);
}

function safeBase(name: string): string {
  const base = String(name ?? '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[.-]+/, '').slice(0, 100);
  return base || 'recordMONK-take';
}

/** Endung auf `.wav` setzen, Pfad-/Sonderzeichen entfernen. */
export function wavFileName(name: string): string {
  return `${safeBase(name)}.wav`;
}

export function exportFileName(name: string, format: RecordExportFormat): string {
  return `${safeBase(name)}.${format === 'flac' ? 'flac' : 'wav'}`;
}

/** RIFF/WAVE-Kopf? */
export function isWavBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  return tag(0) === 'RIFF' && tag(8) === 'WAVE';
}

export interface ParsedWav {
  /** Format des Inhalts; `null` bei nicht unterstützter Kodierung. */
  format: WavExportFormat | null;
  sampleRate: number;
  channels: Float32Array[];
}

/** Liest PCM16/24/32- und Float32-WAV in Float-Kanäle (höchstens 2 Kanäle). */
export function parseWav(data: ArrayBuffer): ParsedWav | null {
  if (!isWavBytes(new Uint8Array(data, 0, Math.min(12, data.byteLength)))) return null;
  const v = new DataView(data);
  const tag = (o: number) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  let o = 12;
  let fmtTag = 0, numCh = 0, rate = 0, bits = 0;
  let dataOff = -1, dataLen = 0;
  while (o + 8 <= data.byteLength) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === 'fmt ' && o + 24 <= data.byteLength) {
      fmtTag = v.getUint16(o + 8, true);
      numCh = v.getUint16(o + 10, true);
      rate = v.getUint32(o + 12, true);
      bits = v.getUint16(o + 22, true);
      if (fmtTag === 0xfffe && size >= 40 && o + 34 <= data.byteLength) fmtTag = v.getUint16(o + 32, true);
    } else if (id === 'data') {
      dataOff = o + 8;
      dataLen = Math.min(size, data.byteLength - dataOff);
      break;
    }
    o += 8 + size + (size & 1);
  }
  if (dataOff < 0 || numCh < 1 || rate <= 0) return null;
  const format: WavExportFormat | null =
    fmtTag === 1 && bits === 16 ? 'pcm16' : fmtTag === 1 && bits === 24 ? 'pcm24' : fmtTag === 3 && bits === 32 ? 'float32' : null;
  const readable = format !== null || (fmtTag === 1 && bits === 32);
  if (!readable) return { format: null, sampleRate: rate, channels: [] };
  const bps = bits / 8;
  const frames = Math.floor(dataLen / (bps * numCh));
  const outCh = Math.min(2, numCh);
  const channels = Array.from({ length: outCh }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let ch = 0; ch < outCh; ch++) {
      const p = dataOff + (i * numCh + ch) * bps;
      let s: number;
      if (fmtTag === 3) s = v.getFloat32(p, true);
      else if (bits === 16) s = v.getInt16(p, true) / 0x8000;
      else if (bits === 24) s = (((v.getUint8(p + 2) << 24) | (v.getUint8(p + 1) << 16) | (v.getUint8(p) << 8)) >> 8) / 0x800000;
      else s = v.getInt32(p, true) / 0x80000000;
      channels[ch][i] = s;
    }
  }
  return { format: fmtTag === 1 && bits === 32 ? null : format, sampleRate: rate, channels };
}

async function fetchServerTake(url: string | undefined | null, deps: RecordingDownloadDeps): Promise<ArrayBuffer> {
  if (!url || (!deps.allowLocal && !isServerAudioUrl(url))) {
    throw new RecordingDownloadError('NOT_ON_SERVER', 'Aufnahme ist noch nicht auf dem Server.');
  }
  try {
    const res = await deps.fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.arrayBuffer();
  } catch (e) {
    throw new RecordingDownloadError('FETCH_FAILED', `Server-Abruf fehlgeschlagen: ${(e as Error).message}`);
  }
}

/** Kodiert die Server-Daten als WAV im Zielformat (Durchlauf bei gleichem Format). */
async function toWav(data: ArrayBuffer, target: WavExportFormat, deps: RecordingDownloadDeps, keepPcm: boolean): Promise<Blob> {
  const parsed = parseWav(data);
  if (parsed && (parsed.format === target || (keepPcm && (parsed.format === 'pcm16' || parsed.format === 'pcm24')))) {
    return new Blob([data], { type: 'audio/wav' });
  }
  if (parsed && parsed.channels.length > 0) {
    return encodeWav(parsed.channels, parsed.sampleRate, { format: target });
  }
  try {
    const buf = await deps.decode(data);
    const chs = Array.from({ length: Math.min(2, buf.numberOfChannels) }, (_, i) => buf.getChannelData(i));
    return encodeWav(chs, buf.sampleRate, { format: target });
  } catch (e) {
    throw new RecordingDownloadError('DECODE_FAILED', `Aufnahme nicht lesbar: ${(e as Error).message}`);
  }
}

/**
 * WAV → FLAC über `POST /api/record/export-flac` (ffmpeg serverseitig, nichts
 * wird dort gespeichert). Gemeinsamer Weg für Take-Download, Bounce und Stems.
 */
export async function encodeFlacOnServer(
  wav: Blob,
  name: string,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<Blob> {
  try {
    const res = await fetchFn(`${RECORD_FLAC_ENDPOINT}?name=${encodeURIComponent(safeBase(name))}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wav,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Blob([await res.arrayBuffer()], { type: 'audio/flac' });
  } catch (e) {
    throw new RecordingDownloadError('FLAC_FAILED', `FLAC-Export fehlgeschlagen: ${(e as Error).message}`);
  }
}

/**
 * TODO J1: fertig gerendertes Audio (z. B. Bounce) im Recorder-Exportformat
 * kodieren: 16/24 Bit mit TPDF-Dither, 32 Bit Float, FLAC über den Server
 * (aus 24-Bit-WAV mit Dither).
 */
export async function encodeRecordExport(
  channels: readonly Float32Array[],
  sampleRate: number,
  format: RecordExportFormat,
  name: string,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<{ blob: Blob; fileName: string; format: RecordExportFormat }> {
  const fmt = isRecordExportFormat(format) ? format : DEFAULT_RECORD_EXPORT_FORMAT;
  if (fmt !== 'flac') return { blob: encodeWav(channels, sampleRate, { format: fmt }), fileName: exportFileName(name, fmt), format: fmt };
  const wav = encodeWav(channels, sampleRate, { format: 'pcm24' });
  return { blob: await encodeFlacOnServer(wav, name, fetchFn), fileName: exportFileName(name, 'flac'), format: 'flac' };
}

/** Lädt den Take vom Server und speichert ihn im gewählten Format (Nutzeraktion). */
export async function downloadRecording(
  url: string | undefined | null,
  name: string,
  format: RecordExportFormat,
  deps: RecordingDownloadDeps,
): Promise<UserSaveResult> {
  const fmt = isRecordExportFormat(format) ? format : DEFAULT_RECORD_EXPORT_FORMAT;
  const data = await fetchServerTake(url, deps);
  if (fmt !== 'flac') {
    return deps.save(await toWav(data, fmt, deps, false), exportFileName(name, fmt), fmt);
  }
  // FLAC: 16/24-Bit-PCM unverändert schicken (verlustfrei), sonst 24 Bit mit Dither.
  const wav = await toWav(data, 'pcm24', deps, true);
  const flac = await encodeFlacOnServer(wav, name, deps.fetch);
  return deps.save(flac, exportFileName(name, 'flac'), 'flac');
}

/** Standard-Abhängigkeiten im Browser (Speichern über userExport.ts). */
export function browserRecordingDownloadDeps(decode: RecordingDownloadDeps['decode'], allowLocal = false): RecordingDownloadDeps {
  return {
    allowLocal,
    fetch: (u, init) => fetch(u, init),
    decode,
    save: (blob, fileName, format) => saveBlobToUserFile(blob, fileName, format === 'flac' ? FLAC_FILE_TYPE : WAV_FILE_TYPE),
  };
}
