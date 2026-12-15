/**
 * audioMONASTRY · Stem-Paket-Export (TODO J5)
 * ===========================================
 * Baut aus kanalgetrennten Aufnahmen ein Paket: je Kanal eine WAV-Datei mit
 * GLEICHER Länge und GLEICHEM Startpunkt (früheste Startposition aller Kanäle,
 * fehlende Abschnitte als Stille) plus eine kleine JSON-Datei mit BPM,
 * Taktart, Tempo-Map und Kanalnamen. Download bei EINER Nutzeraktion als
 * Einzeldateien oder als ein ZIP („stored“, `storeZip.ts`, ohne Abhängigkeit)
 * (Ausnahme „Nutzerexporte“, AGENTS.md §2.2; Speichern über userExport.ts).
 *
 * Reine Funktionen; erfundene Daten gibt es nicht: der Aufrufer liefert
 * echtes Kanal-Audio. Eine kanalgetrennte Quelle fehlt heute (TODO J5).
 */
import { encodeWav, type WavExportFormat } from './wavEncode';
import { downloadBlob } from './userExport';
import { buildStoreZip } from './storeZip';

export interface StemInput {
  /** Kanalname, z. B. „Kanal 1 – Drums“. */
  name: string;
  /** 1–2 Kanäle (mono/stereo), gleiche Länge je Stem. */
  channels: readonly Float32Array[];
  /** Startposition in Frames auf der gemeinsamen Zeitachse. */
  startFrame: number;
}

export interface StemPackageInput {
  stems: readonly StemInput[];
  sampleRate: number;
  format: WavExportFormat;
  bpm?: number | null;
  /** z. B. [4, 4]; weglassen, wenn unbekannt. */
  timeSignature?: readonly [number, number] | null;
  /** Dateinamen-Präfix. */
  baseName?: string;
  /**
   * TODO 2.6 I4: Tempo-/Taktartwechsel im Paketfenster (Sekunden ab Paketanfang,
   * aus der Tempo-Map). Fehlt → ein Eintrag mit konstantem Projekttempo.
   */
  tempoChanges?: readonly { time: number; bpm: number; timeSignature: readonly [number, number] }[] | null;
  /** TODO 2.6 I4: musikalische Tempo-Map des Projekts (Takt, BPM, Taktart). */
  projectTempoMap?: readonly { bar: number; bpm: number; timeSig: string }[] | null;
}

export interface StemPackageManifest {
  format: 'audioMONASTRY-stem-package';
  version: 1;
  sampleRate: number;
  sampleFormat: WavExportFormat;
  frames: number;
  startFrame: number;
  bpm: number | null;
  timeSignature: [number, number] | null;
  /** Tempo-Map (heute ein Eintrag: konstantes Projekttempo ab Frame 0 des Pakets). */
  tempoMap: { frame: number; bpm: number; timeSignature: [number, number] | null }[];
  /** TODO 2.6 I4: nur vorhanden, wenn das Projekt Tempo-/Taktartwechsel hat. */
  projectTempoMap?: { bar: number; bpm: number; timeSig: string }[];
  channels: { index: number; name: string; file: string }[];
}

export interface StemPackageFile {
  fileName: string;
  blob: Blob;
}

export interface StemPackage {
  manifest: StemPackageManifest;
  /** Gleich lange, gleich startende Kanäle (vor der WAV-Kodierung). */
  aligned: Float32Array[][];
  files: StemPackageFile[];
}

const safeName = (s: string): string =>
  String(s ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|-+$/g, '').slice(0, 60);

/** Richtet alle Stems auf gemeinsamen Start und gemeinsame Länge aus. */
export function alignStems(stems: readonly StemInput[]): { startFrame: number; frames: number; aligned: Float32Array[][] } {
  if (stems.length === 0) return { startFrame: 0, frames: 0, aligned: [] };
  let start = Infinity;
  let end = 0;
  for (const s of stems) {
    if (!Number.isInteger(s.startFrame) || s.startFrame < 0) throw new Error(`Ungültiger Startpunkt für „${s.name}“`);
    const len = Math.max(0, ...s.channels.map((c) => c.length));
    start = Math.min(start, s.startFrame);
    end = Math.max(end, s.startFrame + len);
  }
  const frames = end - start;
  const aligned = stems.map((s) => {
    const n = Math.max(1, Math.min(2, s.channels.length));
    const out: Float32Array[] = [];
    for (let ch = 0; ch < n; ch++) {
      const buf = new Float32Array(frames);
      const src = s.channels[ch];
      if (src) buf.set(src, s.startFrame - start);
      out.push(buf);
    }
    return out;
  });
  return { startFrame: start, frames, aligned };
}

export function buildStemPackage(input: StemPackageInput): StemPackage {
  if (input.stems.length === 0) throw new Error('Keine Kanäle für das Stem-Paket');
  const base = safeName(input.baseName ?? '') || 'audioMONASTRY-stems';
  const { startFrame, frames, aligned } = alignStems(input.stems);
  const files: StemPackageFile[] = [];
  const channels = input.stems.map((s, i) => {
    const file = `${base}-${String(i + 1).padStart(2, '0')}-${safeName(s.name) || 'kanal'}.wav`;
    files.push({ fileName: file, blob: encodeWav(aligned[i], input.sampleRate, { format: input.format }) });
    return { index: i + 1, name: s.name, file };
  });
  const bpm = typeof input.bpm === 'number' && Number.isFinite(input.bpm) && input.bpm > 0 ? input.bpm : null;
  const ts = input.timeSignature;
  const manifest: StemPackageManifest = {
    format: 'audioMONASTRY-stem-package',
    version: 1,
    sampleRate: Math.round(input.sampleRate),
    sampleFormat: input.format,
    frames,
    startFrame,
    bpm,
    timeSignature: ts && ts[0] > 0 && ts[1] > 0 ? [ts[0], ts[1]] : null,
    tempoMap: [],
    channels,
  };
  const changes = input.tempoChanges ?? [];
  if (bpm !== null && changes.length > 0) {
    for (const c of changes) {
      if (!(c.time >= 0) || !(c.bpm > 0)) continue;
      manifest.tempoMap.push({ frame: Math.round(c.time * input.sampleRate), bpm: c.bpm, timeSignature: [c.timeSignature[0], c.timeSignature[1]] });
    }
  } else if (bpm !== null) manifest.tempoMap.push({ frame: 0, bpm, timeSignature: manifest.timeSignature });
  if (input.projectTempoMap && input.projectTempoMap.length > 0) {
    manifest.projectTempoMap = input.projectTempoMap.map((c) => ({ bar: c.bar, bpm: c.bpm, timeSig: c.timeSig }));
  }
  files.push({
    fileName: `${base}.json`,
    blob: new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }),
  });
  return { manifest, aligned, files };
}

/**
 * Lädt alle Dateien des Pakets nacheinander herunter – aufzurufen direkt aus
 * EINER Nutzeraktion (Klick). `save` ist für Tests injizierbar.
 */
export function downloadStemPackage(pkg: StemPackage, save: (blob: Blob, fileName: string) => void = downloadBlob): number {
  for (const f of pkg.files) save(f.blob, f.fileName);
  return pkg.files.length;
}

/** TODO J5: alle Dateien des Pakets als EIN ZIP („stored“) – nur aus einer Nutzeraktion. */
export async function stemPackageZip(files: readonly StemPackageFile[]): Promise<Blob> {
  const entries = await Promise.all(files.map(async (f) => ({ name: f.fileName, data: new Uint8Array(await f.blob.arrayBuffer()) })));
  return new Blob([buildStoreZip(entries)], { type: 'application/zip' });
}
