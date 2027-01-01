/**
 * audioMONASTRY · Prozessübergreifende Dateisperre
 * ================================================
 * Promise-Ketten gelten nur im eigenen Prozess. Zwei App-Instanzen auf dem
 * gleichen Volume (Chunk-Uploads, Index) brauchen eine Sperre, die der Kernel
 * sieht.
 *
 * Umsetzung: exklusive Lock-Datei (`wx`). Der erste Prozess erzeugt sie, alle
 * anderen warten. Stale Locks (Prozess tot oder älter als `staleMs`) werden
 * übernommen. Kein natives `flock` nötig – funktioniert auf gemeinsamem Volume
 * (NFS mit Einschränkung: `wx` ist dort nicht überall atomar; für lokalen
 * oder Block-Storage ist es korrekt).
 */
import { open, stat, unlink, writeFile } from 'node:fs/promises';

export interface FileLockOptions {
  /** Wie lange auf die Sperre gewartet wird. */
  timeoutMs?: number;
  /** Ab wann ein bestehendes Lock als verwaist gilt. */
  staleMs?: number;
  /** Abstand zwischen Versuchen. */
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 30_000;
const DEFAULT_POLL_MS = 40;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

/**
 * Führt `fn` unter einer exklusiven Dateisperre aus.
 * Wirft `FileLockTimeoutError`, wenn die Sperre nicht rechtzeitig frei wird.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  const owner = `${process.pid}:${Date.now()}`;

  for (;;) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(owner);
      } catch { /* Inhalt ist Diagnose, nicht die Sperre */ }
      try {
        return await fn();
      } finally {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      if (await isStale(lockPath, staleMs)) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new FileLockTimeoutError(lockPath);
      }
      await sleep(pollMs);
    }
  }
}

export class FileLockTimeoutError extends Error {
  constructor(lockPath: string) {
    super(`Dateisperre nicht erhalten: ${lockPath}`);
    this.name = 'FileLockTimeoutError';
  }
}

/** Schreibt eine kleine Owner-Datei (Tests / Diagnose). */
export async function writeLockOwner(lockPath: string, owner: string): Promise<void> {
  await writeFile(lockPath, owner);
}
