/**
 * audioMONASTRY · Manifest-gebundene Grenzen der Vast-Flotte (2026-12-14)
 * =====================================================================
 * Eine Quelle: `services/audiomonastry-ai-runtime/model_manifest.json`. Der
 * Server liest hier dieselben Werte, die die Runtime-Handler durchsetzen:
 *
 *   * `timeout` (s)         – der Server wartet mindestens so lange wie der Handler.
 *   * `maxDuration` (s)     – SonicMaster: Eingang vor dem Versand pruefen (240 s).
 *   * `semanticTokensPerSecond` / `maxSemanticTokens` – YuE2: Dauer -> Tokenbudget.
 *
 * Nur Manifest-IDs sind serverseitig routbar (`MANIFEST_MODEL_IDS`).
 */
import runtimeManifest from '../../../../services/audiomonastry-ai-runtime/model_manifest.json';
import { wavDurationSeconds } from '../../../utils/wavBase64Duration';

interface ManifestLimitEntry {
  id: string;
  timeout?: number;
  maxDuration?: number;
  semanticTokensPerSecond?: number;
  maxSemanticTokens?: number;
}

const ENTRIES: readonly ManifestLimitEntry[] = runtimeManifest.models as readonly ManifestLimitEntry[];
const BY_ID = new Map(ENTRIES.map((entry) => [entry.id, entry]));

/** Alle Modell-IDs aus model_manifest.json. */
export const MANIFEST_MODEL_IDS: ReadonlySet<string> = new Set(ENTRIES.map((entry) => entry.id));

/** Handler-Wartezeit des Modells laut Manifest in ms (undefined = nicht im Manifest). */
export function manifestTimeoutMs(model: string): number | undefined {
  const seconds = BY_ID.get(model)?.timeout;
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : undefined;
}

/** Server-Frist eines Pod-Jobs: nie kuerzer als die Manifest-Frist des Modells. */
export function podTaskDeadlineMs(model: string, configuredMs: number): number {
  return Math.max(1, configuredMs, manifestTimeoutMs(model) ?? 0);
}

/**
 * YuE2 braucht 25 Tokens je Sekunde (VAE: 48 kHz / 1920; gemessen 2026-12-31: 3908 Tokens = 156,3 s). Die 50 im
 * Manifest war eine Annahme und ergab doppelt so lange Songs; das Manifest gehoert zum gebauten Image.
 */
const YUE2_TOKENS_PER_SECOND = 25;
/** Der Handler lehnt Ausgaben ueber 32 MB ab; 24-Bit-FLAC brauchte gemessen 0,19 MB/s. */
export const YUE2_MAX_SECONDS = 150;

/** YuE2: Semantic-Token-Budget aus der gewuenschten Dauer, mit 10 % Luft fuer den Schluss; hoechstens 160 s. */
export function yue2MaxSemanticTokens(durationSeconds: number): number {
  const entry = BY_ID.get('yue2-3b');
  const max = Math.min(entry?.maxSemanticTokens ?? 9000, 160 * YUE2_TOKENS_PER_SECOND);
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 1;
  return Math.max(32, Math.min(max, Math.round(seconds * YUE2_TOKENS_PER_SECOND * 1.1)));
}

/**
 * SonicMaster-Eingang gegen `maxDuration` pruefen, bevor Audio zur GPU geht.
 * `null` = durchlassen. Nicht-WAV-Dauer ist ohne Decode unbekannt; dann prueft der Handler.
 */
export function sonicmasterInputViolation(input: unknown): string | null {
  const limit = BY_ID.get('sonicmaster')?.maxDuration;
  if (!limit || !input || typeof input !== 'object') return null;
  const record = input as Record<string, unknown>;
  const data = typeof record.audio === 'string' && record.audio
    ? record.audio
    : typeof record.audioBase64 === 'string' ? record.audioBase64 : '';
  if (!data) return null;
  const seconds = wavDurationSeconds(data);
  if (seconds === null || seconds <= limit) return null;
  return `SonicMaster verarbeitet höchstens ${limit} s Audio; die Eingabe ist ${Math.round(seconds)} s lang. Bitte kürzen oder in Abschnitten mastern.`;
}
