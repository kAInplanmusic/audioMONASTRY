/**
 * Speicherbudget für Uploads, die ganz im Speicher verarbeitet werden.
 *
 * Ohne Budget lagen alle gleichzeitigen Uploads auf einmal im Speicher: 12 × 32 MB brachten
 * den Server zum Absturz – mitsamt laufender Session. Wer nicht mehr hineinpasst, wartet; sein
 * Körper wird so lange nicht gelesen (die Verbindung drosselt den Sender von selbst).
 */
export class MemoryBudget {
  private used = 0;
  private readonly waiting: { bytes: number; start: () => void }[] = [];

  constructor(private readonly maxBytes: number) {}

  /** Wartet auf Platz und liefert die Freigabe. Ein einzelner großer Upload darf immer, dann aber allein. */
  async acquire(bytes: number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.waiting.length > 0 || !this.fits(bytes)) {
      await new Promise<void>((resolve, reject) => {
        const entry = { bytes, start: () => { signal?.removeEventListener('abort', onAbort); resolve(); } };
        const onAbort = () => {
          this.waiting.splice(this.waiting.indexOf(entry), 1);
          reject(signal!.reason);
          this.next();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiting.push(entry);
      });
    } else {
      this.used += bytes;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used -= bytes;
      this.next();
    };
  }

  private fits(bytes: number): boolean {
    return this.used === 0 || this.used + bytes <= this.maxBytes;
  }

  private next(): void {
    while (this.waiting.length > 0 && this.fits(this.waiting[0].bytes)) {
      const entry = this.waiting.shift()!;
      this.used += entry.bytes;
      entry.start();
    }
  }
}

/** `{"data":"<base64>"}` ohne Umweg über riesige Zeichenketten auf dem Heap. */
export function base64JsonBody(data: Buffer): Uint8Array<ArrayBuffer> {
  const head = '{"data":"';
  const out = Buffer.alloc(head.length + Math.ceil(data.length / 3) * 4 + 2);
  let at = out.write(head, 'latin1');
  const step = 3 * 256 * 1024;
  for (let i = 0; i < data.length; i += step) at += out.write(data.toString('base64', i, Math.min(i + step, data.length)), at, 'latin1');
  out.write('"}', at, 'latin1');
  return out;
}
