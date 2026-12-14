/**
 * audioMONASTRY · Stem-Export aus dem kanalgetrennten Abgriff (TODO J5)
 * =====================================================================
 * Verbindet `StemCaptureRing` (sampleguenau ausgerichtete V2-Kanäle nach dem
 * Kanalzug) mit `buildStemPackage`. Reine Funktion; die UI ruft sie nur für
 * den Halter von recordMONK auf.
 *
 * Format: dieselbe Wahl wie der recordMONK-Download (`record.exportFormat`).
 * 16/24 Bit (TPDF-Dither) und 32 Bit Float gehen direkt; FLAC gibt es für das
 * Stem-Paket (noch) nicht – dann wird 24-Bit-WAV geschrieben und das im
 * Ergebnis ausgewiesen.
 */
import { SOURCE_CHANNEL_NUMBERS, type SourcePluginId } from '../../plugins/sourceChannels';
import { buildStemPackage, type StemInput, type StemPackage } from '../../utils/stemPackage';
import type { WavExportFormat } from '../../utils/wavEncode';
import type { StemCaptureData } from './stemCaptureRing';

export type StemRecordFormat = WavExportFormat | 'flac';

/** WAV-Format des Stem-Pakets zur Recorder-Formatwahl. */
export function stemWavFormat(format: StemRecordFormat): { format: WavExportFormat; substituted: boolean } {
  if (format === 'pcm16' || format === 'pcm24' || format === 'float32') return { format, substituted: false };
  return { format: 'pcm24', substituted: true };
}

/** Anzeigename je V2-Kanal (Index 0 = channel1) aus der einzigen Kanalnummernquelle. */
export function stemChannelName(index: number): string {
  const n = index + 1;
  const plugin = (Object.keys(SOURCE_CHANNEL_NUMBERS) as SourcePluginId[]).find((id) => SOURCE_CHANNEL_NUMBERS[id] === n);
  return plugin ? `Kanal ${n} - ${plugin}MONK` : `Kanal ${n}`;
}

const isSilent = (ch: readonly Float32Array[]): boolean => ch.every((c) => c.every((v) => v === 0));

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
}

export interface StemExportResult {
  pkg: StemPackage;
  /** FLAC gewählt → 24-Bit-WAV geschrieben. */
  formatSubstituted: boolean;
}

/** Baut das Stem-Paket; `null`, wenn kein Halter oder nichts aufgenommen wurde. */
export function buildStemExport(input: StemExportInput): StemExportResult | null {
  if (!input.isHolder) return null;
  const { data } = input;
  if (!(data.frames > 0) || !(data.sampleRate > 0)) return null;
  const stems: StemInput[] = [];
  data.channels.forEach((ch, i) => {
    if (input.skipSilent !== false && isSilent(ch)) return;
    stems.push({ name: stemChannelName(i), channels: ch, startFrame: data.startFrame });
  });
  if (stems.length === 0) return null;
  const wav = stemWavFormat(input.format);
  const pkg = buildStemPackage({
    stems,
    sampleRate: data.sampleRate,
    format: wav.format,
    bpm: input.bpm ?? null,
    timeSignature: input.timeSignature ?? null,
    baseName: input.baseName,
  });
  return { pkg, formatSubstituted: wav.substituted };
}
