/**
 * TODO 3.3: Blockraster des Backend-Main-Mixers. Beiträge kommen in 10-ms-Paketen;
 * jeder Block wird erst nach seinem letzten Sample gerendert, kodiert und versendet,
 * die Blockdauer liegt also vollständig auf der Main-Latenz. Erlaubt sind nur Werte,
 * die bei allen Main-Raten (48/96/192 kHz) ganzzahlige Frames ergeben.
 * Messwerte und Begründung des Standards: TODO.md 3.3.
 */
export const BACKEND_MAIN_BLOCK_MS_OPTIONS = [10, 20, 50, 100] as const;
export type BackendMainBlockMs = typeof BACKEND_MAIN_BLOCK_MS_OPTIONS[number];
export const BACKEND_MAIN_DEFAULT_BLOCK_MS: BackendMainBlockMs = 10;
/** Gap-Rampenlänge wie beim früheren 100-ms-Raster (min(192, 10 % des Blocks)), unabhängig von der Blockgröße. */
export const BACKEND_MAIN_FADE_SAMPLES = 192;

export function parseBackendMainBlockMs(value: unknown = process.env.BACKEND_MAIN_BLOCK_MS): BackendMainBlockMs {
  if (value === undefined || value === '') return BACKEND_MAIN_DEFAULT_BLOCK_MS;
  const parsed = typeof value === 'number' ? value : /^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN;
  if (!(BACKEND_MAIN_BLOCK_MS_OPTIONS as readonly number[]).includes(parsed)) throw new RangeError(`BACKEND_MAIN_BLOCK_MS must be one of ${BACKEND_MAIN_BLOCK_MS_OPTIONS.join('/')}`);
  return parsed as BackendMainBlockMs;
}

export function backendMainBlockFrames(sampleRate: number, blockMs: BackendMainBlockMs): number {
  return sampleRate * blockMs / 1000;
}
