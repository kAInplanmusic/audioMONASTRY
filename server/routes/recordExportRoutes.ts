/**
 * recordMONK · FLAC-Export (TODO J1 „Export ehrlich“)
 * ====================================================
 * Der Browser hat keinen FLAC-Encoder. Der Client kodiert den Take als
 * 24-Bit-WAV (TPDF-Dither, `encodeWav()`), schickt ihn hierher und bekommt FLAC
 * zurück. Nichts wird gespeichert: ffmpeg liest stdin und schreibt stdout.
 *
 *   POST /api/record/export-flac   Body: WAV (audio/wav | application/octet-stream)
 *
 * Auth: liegt unter `/api` und damit hinter derselben Studio-Auth-Middleware
 * wie alle Studio-Routen (server.ts). ffmpeg wird mit Argument-Array gestartet
 * (kein Shell-Aufruf), Eingabe nur über `pipe:0`, Protokolle auf `pipe` begrenzt.
 * Bittiefe: 24 Bit (oder 32-Bit-Float) → FLAC 24 Bit, 16 Bit → FLAC 16 Bit.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import express, { type Express } from 'express';

export const RECORD_FLAC_ROUTE = '/api/record/export-flac';
/** Standardgrenze: ca. 25 min Stereo 96 kHz/24 Bit. */
export const RECORD_FLAC_MAX_BYTES = 512 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 300_000;

export type SpawnFn = typeof nodeSpawn;

export interface WavInfo {
  formatTag: number;
  bitsPerSample: number;
  channels: number;
  sampleRate: number;
}

/** Liest den fmt-Chunk eines RIFF/WAVE-Puffers; `null`, wenn kein gültiges WAV. */
export function parseWavInfo(buf: Buffer): WavInfo | null {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let o = 12;
  while (o + 8 <= buf.length) {
    const id = buf.toString('ascii', o, o + 4);
    const size = buf.readUInt32LE(o + 4);
    if (id === 'fmt ' && o + 24 <= buf.length) {
      return {
        formatTag: buf.readUInt16LE(o + 8),
        channels: buf.readUInt16LE(o + 10),
        sampleRate: buf.readUInt32LE(o + 12),
        bitsPerSample: buf.readUInt16LE(o + 22),
      };
    }
    o += 8 + size + (size & 1);
  }
  return null;
}

/** Deterministische ffmpeg-Argumente (testbar ohne Binary). */
export function buildFlacArgs(info: WavInfo): string[] {
  const hiRes = info.bitsPerSample > 16;
  return [
    '-hide_banner', '-nostdin', '-v', 'error',
    '-protocol_whitelist', 'pipe',
    '-f', 'wav', '-i', 'pipe:0',
    '-vn', '-c:a', 'flac', '-compression_level', '8',
    '-sample_fmt', hiRes ? 's32' : 's16',
    ...(hiRes ? ['-bits_per_raw_sample', '24'] : []),
    '-f', 'flac', 'pipe:1',
  ];
}

export class FlacExportError extends Error {
  constructor(public readonly code: 'NO_FFMPEG' | 'ENCODE_FAILED', message: string) {
    super(message);
    this.name = 'FlacExportError';
  }
}

export function wavToFlac(wav: Buffer, info: WavInfo, opts: { spawn?: SpawnFn; ffmpegPath?: string } = {}): Promise<Buffer> {
  const spawn = opts.spawn ?? nodeSpawn;
  const bin = opts.ffmpegPath || (process.env.FFMPEG_PATH || '').trim() || 'ffmpeg';
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, buildFlacArgs(info), { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    const out: Buffer[] = [];
    let err = '';
    let done = false;
    const finish = (e: Error | null, data?: Buffer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (e) reject(e); else resolve(data as Buffer);
    };
    const timer = setTimeout(() => { proc.kill('SIGKILL'); finish(new FlacExportError('ENCODE_FAILED', 'ffmpeg-Zeitlimit')); }, FFMPEG_TIMEOUT_MS);
    proc.stdout?.on('data', (c: Buffer) => out.push(c));
    proc.stderr?.on('data', (c: Buffer) => { if (err.length < 2000) err += c.toString(); });
    proc.on('error', (e: NodeJS.ErrnoException) => finish(new FlacExportError(e.code === 'ENOENT' ? 'NO_FFMPEG' : 'ENCODE_FAILED', e.message)));
    proc.on('close', (code: number | null) => {
      if (code === 0) finish(null, Buffer.concat(out));
      else finish(new FlacExportError('ENCODE_FAILED', err.trim().slice(0, 300) || `ffmpeg exit ${code}`));
    });
    proc.stdin?.on('error', () => undefined);
    proc.stdin?.end(wav);
  });
}

/** Dateiname für Content-Disposition (nur sichere Zeichen). */
export function flacFileName(raw: unknown): string {
  const base = String(raw ?? '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[.-]+/, '').slice(0, 100);
  return `${base || 'recordMONK-take'}.flac`;
}

export interface RecordExportRouteOptions {
  maxBytes?: number;
  spawn?: SpawnFn;
  ffmpegPath?: string;
}

export function registerRecordExportRoutes(app: Express, options: RecordExportRouteOptions = {}): void {
  const maxBytes = options.maxBytes ?? RECORD_FLAC_MAX_BYTES;
  app.post(
    RECORD_FLAC_ROUTE,
    express.raw({ type: ['audio/*', 'application/octet-stream'], limit: maxBytes }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const info = parseWavInfo(body);
      if (!info || !(info.formatTag === 1 || info.formatTag === 3 || info.formatTag === 0xfffe)) {
        return res.status(400).json({ error: 'INVALID_WAV' });
      }
      try {
        const flac = await wavToFlac(body, info, { spawn: options.spawn, ffmpegPath: options.ffmpegPath });
        res.setHeader('Content-Type', 'audio/flac');
        res.setHeader('Content-Disposition', `attachment; filename="${flacFileName(req.query.name)}"`);
        return res.status(200).send(flac);
      } catch (e) {
        const code = e instanceof FlacExportError ? e.code : 'ENCODE_FAILED';
        return res.status(code === 'NO_FFMPEG' ? 503 : 500).json({ error: code });
      }
    },
  );
  // Zu große Bodies: express.raw wirft 413 – als JSON beantworten.
  app.use(RECORD_FLAC_ROUTE, (err: { type?: string; status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.too.large' || err?.status === 413) return res.status(413).json({ error: 'TOO_LARGE', maxBytes });
    return next(err);
  });
}
