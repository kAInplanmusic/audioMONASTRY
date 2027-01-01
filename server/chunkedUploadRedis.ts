/**
 * audioMONASTRY · Redis-basierter Chunked Upload Store (U-5)
 * ============================================================
 * Für Multi-Instance-Operation: Init/Status/Complete müssen
 * über alle Instanzen hinweg konsistent sein.
 *
 * Schnittstelle ist kompatibel zu ChunkedUploadStore, nutzt aber
 * Redis Hashes + Keys für Metadaten und Chunk-Daten.
 *
 * Schema:
 * - meta:{uploadId} -> Hash mit JSON-Feldern (oder Serialisierung)
 * - chunks:{uploadId}:{index} -> Chunk-Daten (Binary)
 * - index:{uploadId} -> Set von geschriebenen Chunk-Indizes
 * - ttl auf allen Keys (DEFAULT_UPLOAD_TTL_MS)
 */
import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_CHUNK_SIZE, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, DEFAULT_UPLOAD_TTL_MS } from './chunkedUpload';
import {
  ChunkUploadMeta,
  ChunkUploadStatus,
  ChunkUploadError,
  UploadTooLargeError,
  IChunkedUploadStore,
} from './chunkedUpload';

/** Redis-Client-Schnittstelle (wie bei LockStore - kein direkter redis-Import). */
export interface ChunkRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode?: 'EX' | 'PX' | 'EXAT' | 'PXAT', ttlMs?: number): Promise<'OK' | null>;
  hset(key: string, field: string, value: string): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  scard(key: string): Promise<number>;
  del(...keys: string[]): Promise<number>;
  exists(...keys: string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  pexpire(key: string, milliseconds: number): Promise<number>;
  keys(pattern: string): Promise<string[]>;
  eval(script: string, numKeys: number, ...keys: string[]): Promise<unknown>;
  evalsha(sha: string, numKeys: number, ...keys: string[]): Promise<unknown>;
  script(load: string, script: string): Promise<string>;
}

function metaKey(uploadId: string): string {
  return `upload:meta:${uploadId}`;
}

function chunkKey(uploadId: string, index: number): string {
  return `upload:chunk:${uploadId}:${index}`;
}

function indexKey(uploadId: string): string {
  return `upload:index:${uploadId}`;
}

function fingerprintKey(fingerprint: string, size: number): string {
  return `upload:fp:${fingerprint}:${size}`;
}

/** Redis-Implementierung des Chunked Upload Stores. */
export class RedisChunkedUploadStore implements IChunkedUploadStore {
  readonly kind = 'redis' as const;
  degraded = false;

  constructor(
    private readonly client: ChunkRedisClient,
    private readonly ttlMs: number = DEFAULT_UPLOAD_TTL_MS,
    private readonly maxBytes: number = 250 * 1024 * 1024,
  ) {}

  private ttlSeconds(): number {
    return Math.ceil(this.ttlMs / 1000);
  }

  /** Sitzung anlegen - oder eine bestehende (gleicher Fingerabdruck, gleiche Groesse) fortsetzen. */
  async init(input: {
    filename: string;
    size: number;
    chunkSize: number;
    contentType?: string;
    fields?: Record<string, string>;
    fingerprint?: string;
  }): Promise<{ meta: ChunkUploadMeta; status: ChunkUploadStatus }> {
    if (input.size > this.maxBytes) {
      throw new UploadTooLargeError(this.maxBytes);
    }

    const fingerprint = input.fingerprint || createHash('sha256').update(`${input.filename}|${input.size}|0`).digest('hex').slice(0, 32);

    // Vorhandene Sitzung mit gleichem Fingerabdruck suchen
    if (input.fingerprint) {
      const existingId = await this.client.get(fingerprintKey(input.fingerprint, input.size));
      if (existingId) {
        const existing = await this.readMeta(existingId);
        if (existing && existing.size === input.size) {
          const meta: ChunkUploadMeta = {
            ...existing,
            fields: { ...existing.fields, ...(input.fields ?? {}) },
            updatedAt: Date.now(),
          };
          await this.writeMeta(meta);
          const status = await this.status(existingId);
          return { meta, status: { ...status, resumed: true } };
        }
      }
    }

    const uploadId = randomUUID();
    const now = Date.now();
    const meta: ChunkUploadMeta = {
      uploadId,
      filename: input.filename,
      size: input.size,
      contentType: input.contentType || 'application/octet-stream',
      chunkSize: input.chunkSize,
      fields: input.fields ?? {},
      fingerprint,
      chunks: {},
      createdAt: now,
      updatedAt: now,
    };

    await this.writeMeta(meta);
    await this.client.set(fingerprintKey(fingerprint, input.size), uploadId, 'EX', this.ttlSeconds());

    return { meta, status: { ...(await this.status(uploadId)), resumed: false } };
  }

  private async writeMeta(meta: ChunkUploadMeta): Promise<void> {
    const key = metaKey(meta.uploadId);
    const data = JSON.stringify(meta);
    await this.client.set(key, data, 'EX', this.ttlSeconds());
  }

  async readMeta(uploadId: string): Promise<ChunkUploadMeta | null> {
    const data = await this.client.get(metaKey(uploadId));
    if (!data) return null;
    try {
      return JSON.parse(data) as ChunkUploadMeta;
    } catch {
      return null;
    }
  }

  async status(uploadId: string): Promise<ChunkUploadStatus> {
    const meta = await this.readMeta(uploadId);
    if (!meta) {
      throw new ChunkUploadError('UNKNOWN_UPLOAD', `unbekannte Upload-Sitzung: ${uploadId}`);
    }

    const written: Record<number, number> = {};
    const indexMembers = await this.client.smembers(indexKey(uploadId));
    for (const idxStr of indexMembers) {
      const idx = Number(idxStr);
      if (Number.isInteger(idx)) {
        const chunkData = await this.client.get(chunkKey(uploadId, idx));
        if (chunkData) {
          // Chunk existiert in Redis - Laenge aus Meta nehmen
          const expected = this.expectedChunkSize(meta.size, meta.chunkSize, idx);
          written[idx] = expected;
        }
      }
    }

    const have = this.receivedChunks(meta.size, meta.chunkSize, written);
    const missing = this.missingChunks(meta.size, meta.chunkSize, written);
    const receivedBytes = have.reduce((sum, index) => sum + this.expectedChunkSize(meta.size, meta.chunkSize, index), 0);

    return {
      uploadId: meta.uploadId,
      filename: meta.filename,
      size: meta.size,
      chunkSize: meta.chunkSize,
      receivedChunks: have,
      missingChunks: missing,
      nextIndex: this.nextMissingIndex(meta.size, meta.chunkSize, written),
      receivedBytes,
      complete: missing.length === 0 && meta.size > 0,
      resumed: false,
    };
  }

  async writeChunk(uploadId: string, index: number, data: Buffer): Promise<ChunkUploadStatus> {
    const meta = await this.readMeta(uploadId);
    if (!meta) {
      throw new ChunkUploadError('UNKNOWN_UPLOAD', `unbekannte Upload-Sitzung: ${uploadId}`);
    }

    const total = this.planChunks(meta.size, meta.chunkSize).length;
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      throw new ChunkUploadError('CHUNK_OUT_OF_RANGE', `Chunk-Index ${index} liegt ausserhalb (0..${total - 1})`);
    }

    const want = this.expectedChunkSize(meta.size, meta.chunkSize, index);
    if (data.length > want) {
      throw new ChunkUploadError('CHUNK_TOO_LARGE', `Chunk ${index} hat ${data.length} Bytes, erwartet hoechstens ${want}`);
    }

    // Chunk-Daten in Redis speichern
    await this.client.set(chunkKey(uploadId, index), data.toString('base64'), 'EX', this.ttlSeconds());
    await this.client.sadd(indexKey(uploadId), String(index));
    await this.client.expire(indexKey(uploadId), this.ttlSeconds());

    // Meta aktualisieren (atomic via Lua um Race Conditions zu vermeiden)
    await this.updateMetaChunks(uploadId, index, data.length);

    return this.status(uploadId);
  }

  private async updateMetaChunks(uploadId: string, index: number, chunkLength: number): Promise<void> {
    // Lua-Skript fuer atomares read-modify-write der Chunks
    const script = `
      local metaKey = KEYS[1]
      local index = ARGV[1]
      local length = ARGV[2]
      local ttl = ARGV[3]

      local meta = redis.call('GET', metaKey)
      if not meta then return nil end

      local ok, data = pcall(cjson.decode, meta)
      if not ok then return nil end

      data.chunks = data.chunks or {}
      data.chunks[index] = tonumber(length)
      data.updatedAt = tonumber(ARGV[4])

      redis.call('SET', metaKey, cjson.encode(data), 'EX', ttl)
      return 1
    `;

    const now = Date.now();
    await this.client.eval(script, 1, metaKey(uploadId), String(index), String(chunkLength), String(this.ttlSeconds()), String(now));
  }

  async assemble(uploadId: string): Promise<{ meta: ChunkUploadMeta; data: Uint8Array; sha256: string }> {
    const meta = await this.readMeta(uploadId);
    if (!meta) {
      throw new ChunkUploadError('UNKNOWN_UPLOAD', `unbekannte Upload-Sitzung: ${uploadId}`);
    }

    const status = await this.status(uploadId);
    if (!status.complete) {
      throw new ChunkUploadError(
        'INCOMPLETE',
        `Upload unvollstaendig: ${status.missingChunks.length} Chunk(s) fehlen (naechster: ${status.nextIndex})`,
      );
    }

    // Alle Chunks in der richtigen Reihenfolge zusammenfuegen
    const chunks: Uint8Array[] = [];
    const indices = this.planChunks(meta.size, meta.chunkSize);
    for (const idx of indices) {
      const chunkData = await this.client.get(chunkKey(uploadId, idx));
      if (!chunkData) {
        throw new ChunkUploadError('INCOMPLETE', `Chunk ${idx} fehlt beim Zusammensetzen`);
      }
      chunks.push(Uint8Array.from(Buffer.from(chunkData, 'base64')));
    }

    const data = new Uint8Array(Buffer.concat(chunks.map(c => Buffer.from(c))));
    if (data.length !== meta.size) {
      throw new ChunkUploadError('SIZE_MISMATCH', `zusammengesetzt: ${data.length} Bytes, angekuendigt: ${meta.size}`);
    }

    return { meta, data, sha256: createHash('sha256').update(data).digest('hex') };
  }

  async discard(uploadId: string): Promise<void> {
    const meta = await this.readMeta(uploadId);
    if (meta) {
      // Alle Chunk-Keys loeschen
      const indices = this.planChunks(meta.size, meta.chunkSize);
      const keys = indices.map(idx => chunkKey(uploadId, idx));
      keys.push(metaKey(uploadId), indexKey(uploadId), fingerprintKey(meta.fingerprint, meta.size));
      await this.client.del(...keys);
    }
  }

  async sweep(now = Date.now()): Promise<string[]> {
    // Wir nutzen Redis TTL, daher ist manuelles Sweep nicht noetig
    // Diese Methode bleibt fuer Kompatibilitaet
    return [];
  }

  // Hilfsfunktionen (identisch zur File-Version)
  private planChunks(size: number, chunkSize: number): number[] {
    if (!Number.isFinite(size) || size <= 0) return [];
    const count = Math.ceil(size / chunkSize);
    return Array.from({ length: count }, (_, i) => i);
  }

  private expectedChunkSize(size: number, chunkSize: number, index: number): number {
    const start = index * chunkSize;
    return Math.max(0, Math.min(chunkSize, size - start));
  }

  private chunkOffset(chunkSize: number, index: number): number {
    return index * chunkSize;
  }

  private receivedChunks(size: number, chunkSize: number, written: Record<number, number>): number[] {
    return this.planChunks(size, chunkSize).filter((index) => {
      const have = written[index] ?? 0;
      return have >= this.expectedChunkSize(size, chunkSize, index);
    });
  }

  private missingChunks(size: number, chunkSize: number, written: Record<number, number>): number[] {
    const have = new Set(this.receivedChunks(size, chunkSize, written));
    return this.planChunks(size, chunkSize).filter((index) => !have.has(index));
  }

  private nextMissingIndex(size: number, chunkSize: number, written: Record<number, number>): number | null {
    const missing = this.missingChunks(size, chunkSize, written);
    return missing.length > 0 ? missing[0] : null;
  }
}

/** Factory fuer gemeinsamen Chunk Store (Memory oder Redis). */
export async function createChunkedUploadStore(options: {
  redisClient?: ChunkRedisClient;
  dir?: string;
  ttlMs?: number;
  maxBytes?: number;
}): Promise<IChunkedUploadStore> {
  if (options.redisClient) {
    return new RedisChunkedUploadStore(options.redisClient, options.ttlMs, options.maxBytes);
  }
  // Dynamic import to avoid circular dependency
  const { ChunkedUploadStore } = await import('./chunkedUpload');
  return new ChunkedUploadStore(options.dir, options.ttlMs);
}

// Re-export types
export type { ChunkUploadMeta, ChunkUploadStatus, ChunkUploadError, UploadTooLargeError } from './chunkedUpload';
export { DEFAULT_CHUNK_SIZE, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, DEFAULT_UPLOAD_TTL_MS } from './chunkedUpload';