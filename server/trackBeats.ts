/**
 * Schläge und Takt-Einsen eines Bibliothekstitels für die Visuals (V4).
 * =====================================================================
 * Das Modell `beat-this` der Rolle `ears` hört die Takt-Eins; das Raster im Pult kennt nur Tempo und
 * ersten Schlag. Die Zeiten laufen als `beatPhase`/`barPhase` in den vorhandenen Feature-Strom.
 *
 * Reine Zugabe: ohne laufende Rolle, bei fremder URL oder Fehler gibt es `ok:false`, und der Client nutzt
 * das Raster aus dem Pult. Je URL höchstens ein Lauf (Zwischenspeicher im Prozess, nichts wird geweckt).
 */
import { spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { readLocalMedia } from './localMediaStore.ts';
import { resolveR2Config } from './r2Config.ts';
import { isAllowedR2Key } from './routes/mediaProxyRoutes.ts';
import { presignUrl } from './s3Presign.ts';
import { MemoryBudget } from './uploadMemory.ts';

export type TrackBeatsResult =
  | { ok: true; beats: number[]; downbeats: number[]; bpm: number }
  | { ok: false; reason: 'EARS_NOT_AVAILABLE' | 'TRACK_UNSUPPORTED' | 'TRACK_BEATS_FAILED' };

const SAMPLE_RATE = 22_050;
/** Danach setzt der Client das Raster gleichmäßig fort. */
const MAX_SECONDS = 300;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_CACHED = 64;
const MAX_MARKS = 8192;
/** Ein Titel liegt ganz im Speicher (bis rund 100 MB mit Kopien): immer nur einer zugleich. */
const oneAtATime = new MemoryBudget(1);

export interface TrackBeatsDeps {
  /** Läuft `ears` gerade und darf die App sie benutzen? Weckt nichts. */
  available: () => boolean;
  analyze: (audioBase64: string) => Promise<unknown>;
  loadTitle?: (url: string) => Promise<Buffer | null>;
}

/** Nur eigene Ablagen (Server-Ablage, R2 über die Whitelist der Medienroute), nie eine beliebige URL. */
export async function loadLibraryTitle(url: string): Promise<Buffer | null> {
  const match = /^\/api\/media\/(uploads|r2)\/([^?#]+)$/.exec(url);
  if (!match) return null;
  let name: string;
  try { name = decodeURIComponent(match[2]); } catch { return null; }
  if (match[1] === 'uploads') return readLocalMedia(name);
  const cfg = resolveR2Config(process.env);
  if (!isAllowedR2Key(name) || !cfg.configured || !cfg.hasCredentials) return null;
  const res = await fetch(presignUrl(cfg, 'GET', name, 300), { signal: AbortSignal.timeout(60_000) });
  if (!res.ok || Number(res.headers.get('content-length') ?? 0) > MAX_INPUT_BYTES) {
    await res.body?.cancel();
    return null;
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Beliebiges Audio → kleines Mono-WAV (22,05 kHz, 16 Bit); der Mixer auf demselben Rechner hat Vorrang. */
export function toMonoWav(audio: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe', '-threads', '1', '-i', 'pipe:0', '-map', '0:a:0', '-vn',
      '-t', String(MAX_SECONDS), '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 60_000 });
    try { if (child.pid) setPriority(child.pid, 15); } catch { /* nicht überall erlaubt */ }
    const out: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stdin.on('error', () => { /* ffmpeg hat früher beendet; der Exit-Code entscheidet */ });
    child.on('error', reject);
    child.on('close', (code) => {
      const pcm = Buffer.concat(out);
      if (code !== 0 || !pcm.length) return reject(new Error('Titel nicht dekodierbar'));
      const head = Buffer.alloc(44);
      head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8);
      head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
      head.writeUInt32LE(SAMPLE_RATE, 24); head.writeUInt32LE(SAMPLE_RATE * 2, 28);
      head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
      head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
      resolve(Buffer.concat([head, pcm]));
    });
    child.stdin.end(audio);
  });
}

const marks = (raw: unknown): number[] =>
  (Array.isArray(raw) ? raw : []).filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b).slice(0, MAX_MARKS);

/** Worker-Antwort (`{ result: { beats, downbeats, bpm } }` oder flach) prüfen. */
export function parseTrackBeats(raw: unknown): TrackBeatsResult {
  const outer = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const body = (outer.result && typeof outer.result === 'object' ? outer.result : outer) as Record<string, unknown>;
  const beats = marks(body.beats);
  const bpm = Number(body.bpm);
  if (body.analysis !== 'beats' || beats.length < 4 || !(bpm > 0 && bpm < 400)) return { ok: false, reason: 'TRACK_BEATS_FAILED' };
  return { ok: true, beats, downbeats: marks(body.downbeats), bpm };
}

export function createTrackBeats(deps: TrackBeatsDeps): (url: string) => Promise<TrackBeatsResult> {
  const cache = new Map<string, Promise<TrackBeatsResult>>();
  const load = deps.loadTitle ?? loadLibraryTitle;

  const run = async (url: string): Promise<TrackBeatsResult> => {
    const release = await oneAtATime.acquire(1);
    try {
      const audio = await load(url);
      if (!audio || !audio.length || audio.length > MAX_INPUT_BYTES) return { ok: false, reason: 'TRACK_UNSUPPORTED' };
      return parseTrackBeats(await deps.analyze((await toMonoWav(audio)).toString('base64')));
    } catch (error) {
      console.warn('[visuals] Taktlage nicht bestimmt:', error instanceof Error ? error.message : error);
      return { ok: false, reason: 'TRACK_BEATS_FAILED' };
    } finally {
      release();
    }
  };

  return async (url) => {
    const known = cache.get(url);
    if (known) return known;
    if (!deps.available()) return { ok: false, reason: 'EARS_NOT_AVAILABLE' };
    const job = run(url);
    cache.set(url, job);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
    const result = await job;
    // Ein Ausfall wird nicht festgeschrieben: beim nächsten Auflegen gibt es einen neuen Versuch.
    if (!('beats' in result) && cache.get(url) === job) cache.delete(url);
    return result;
  };
}
