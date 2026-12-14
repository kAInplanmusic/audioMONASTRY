/**
 * audioMONASTRY · server-seitige Master-Payload-Prüfung (FIX F3)
 * =============================================================
 * Ergänzt `src/types/masterPayload.ts` (Grenzen, Klartext, Antwortform) um das,
 * was nur auf dem Server möglich ist: die Messwerte aus dem echten Body ziehen,
 * ohne die 30-MB-Base64-Strings zu dekodieren.
 *
 *   * `decodedBase64Bytes` rechnet die dekodierte Länge aus (O(1), reine
 *     Zeichenarithmetik) – nötig, um eine WAV-Dauer gegen die tatsächliche
 *     Dateigröße abzugleichen.
 *   * `wavDurationSeconds` liest NUR den RIFF-Kopf (erste 6 kB) und rechnet
 *     `data`-Größe / `byteRate`. Damit fällt eine zu lange Spur auf, BEVOR
 *     ~25 MB durch den Proxy und im Dienst durch FFmpeg laufen.
 *
 * BEWUSSTE GRENZE: Die Dauer ist nur für unkomprimierte RIFF/WAVE-Dateien
 * bestimmbar – bei mp3/flac/ogg ist die Spielzeit ohne Decode nicht bekannt.
 * Dort meldet die Prüfung `longestTrackSeconds: null` und der Dienst entscheidet
 * (er misst nach dem Decode und antwortet 400 „Audio zu lang"). Es wird also nie
 * eine Dauer ERFUNDEN; lieber keine Zahl als eine falsche.
 */
import {
  MASTER_PAYLOAD_LIMITS,
  describeMasterPayloadViolation,
  masterTrackEntries,
  type MasterPayloadFacts,
  type MasterPayloadLimits,
  type MasterPayloadViolation,
} from '../src/types/masterPayload';

import { wavDurationSeconds } from '../src/utils/wavBase64Duration';

export { decodedBase64Bytes, stripDataUrlPrefix, wavDurationSeconds } from '../src/utils/wavBase64Duration';

/** Messwerte eines Master-Bodys: Größe (übergeben), Spurenzahl, längste WAV-Spur. */
function masterRequestFacts(payload: Record<string, unknown>, serializedBytes: number): MasterPayloadFacts {
  const entries = masterTrackEntries(payload);
  let longestTrackSeconds: number | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const data = (entry as Record<string, unknown>).data;
    if (typeof data !== 'string') continue;
    const seconds = wavDurationSeconds(data);
    if (seconds !== null && (longestTrackSeconds === null || seconds > longestTrackSeconds)) {
      longestTrackSeconds = seconds;
    }
  }
  return { bytes: serializedBytes, tracks: entries.length, longestTrackSeconds };
}

/** Vollständige Prüfung eines Master-Bodys; `null` = durchlassen. */
export function inspectMasterPayload(
  payload: Record<string, unknown>,
  serializedBytes: number,
  limits: MasterPayloadLimits = MASTER_PAYLOAD_LIMITS,
): MasterPayloadViolation | null {
  return describeMasterPayloadViolation(masterRequestFacts(payload, serializedBytes), limits);
}
