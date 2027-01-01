import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ChunkedUploadStore,
  isWeakFingerprint,
  uploadFingerprint,
} from '../server/chunkedUpload';
import { withFileLock, FileLockTimeoutError } from '../server/fileLock';

const CHUNK = 256 * 1024;

function testBytes(size: number): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buf[i] = (i * 31 + 7) % 256;
  return buf;
}

let dir = '';
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'chunk-consistency-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Chunk-Konsistenz C-1..C-5', () => {
  it('C-3: schwacher Fingerprint setzt keine fremde Sitzung fort', async () => {
    const store = new ChunkedUploadStore(dir);
    const name = 'take.wav';
    const size = CHUNK;
    const weak = uploadFingerprint(name, size, 0);
    expect(isWeakFingerprint(name, size, weak)).toBe(true);

    const first = await store.init({ filename: name, size, chunkSize: CHUNK, fingerprint: weak });
    const second = await store.init({ filename: name, size, chunkSize: CHUNK, fingerprint: weak });
    expect(second.meta.uploadId).not.toBe(first.meta.uploadId);
    expect(second.status.resumed).toBe(false);
  });

  it('C-3: starker Fingerprint (lastModified) setzt fort', async () => {
    const store = new ChunkedUploadStore(dir);
    const fp = uploadFingerprint('take.wav', CHUNK, 12345);
    const first = await store.init({ filename: 'take.wav', size: CHUNK, chunkSize: CHUNK, fingerprint: fp });
    await store.writeChunk(first.meta.uploadId, 0, testBytes(CHUNK));
    const second = await store.init({ filename: 'take.wav', size: CHUNK, chunkSize: CHUNK, fingerprint: fp });
    expect(second.meta.uploadId).toBe(first.meta.uploadId);
    expect(second.status.resumed).toBe(true);
    expect(second.status.complete).toBe(true);
  });

  it('C-4: abweichende Chunk-Bytes werden beim Zusammensetzen abgelehnt', async () => {
    const store = new ChunkedUploadStore(dir);
    const init = await store.init({ filename: 'a.wav', size: CHUNK, chunkSize: CHUNK, fingerprint: uploadFingerprint('a.wav', CHUNK, 9) });
    await store.writeChunk(init.meta.uploadId, 0, testBytes(CHUNK));
    // Bytes auf der Platte verfälschen, Meta-Hash bleibt.
    await writeFile(path.join(dir, `${init.meta.uploadId}.part`), Buffer.alloc(CHUNK, 0));
    await expect(store.assemble(init.meta.uploadId)).rejects.toMatchObject({ code: 'CHUNK_HASH_MISMATCH' });
  });

  it('C-2: zwei Stores auf demselben Verzeichnis serialisieren Meta-Writes', async () => {
    const a = new ChunkedUploadStore(dir);
    const b = new ChunkedUploadStore(dir);
    const init = await a.init({ filename: 'b.wav', size: CHUNK * 2, chunkSize: CHUNK, fingerprint: uploadFingerprint('b.wav', CHUNK * 2, 3) });
    await Promise.all([
      a.writeChunk(init.meta.uploadId, 0, testBytes(CHUNK)),
      b.writeChunk(init.meta.uploadId, 1, testBytes(CHUNK)),
    ]);
    const status = await a.status(init.meta.uploadId);
    expect(status.receivedChunks.sort()).toEqual([0, 1]);
    expect(status.complete).toBe(true);
  });

  it('Dateisperre ist exklusiv', async () => {
    const lock = path.join(dir, 'x.lock');
    let ran = 0;
    await withFileLock(lock, async () => {
      ran += 1;
      await expect(withFileLock(lock, async () => { ran += 10; }, { timeoutMs: 80, pollMs: 20 }))
        .rejects.toBeInstanceOf(FileLockTimeoutError);
    });
    expect(ran).toBe(1);
  });

  it('C-5: assemble liefert sha256 der zusammengesetzten Bytes', async () => {
    const store = new ChunkedUploadStore(dir);
    const bytes = testBytes(CHUNK);
    const init = await store.init({ filename: 'c.wav', size: CHUNK, chunkSize: CHUNK, fingerprint: uploadFingerprint('c.wav', CHUNK, 1) });
    await store.writeChunk(init.meta.uploadId, 0, bytes);
    const assembled = await store.assemble(init.meta.uploadId);
    expect(assembled.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });
});
