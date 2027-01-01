/**
 * audioMONASTRY · Sample-Upload (ARCH-P2-002, Extraktion aus server.ts)
 * ====================================================================
 * Zwei Transportwege, EINE Verarbeitung:
 *
 *   1. POST /api/upload/sample             (multipart/form-data, ein Request)
 *   2. POST /api/upload/chunk/init         (FEAT-P3-003, unterbrechbar)
 *      PUT  /api/upload/chunk/:id/:index
 *      GET  /api/upload/chunk/:id
 *      POST /api/upload/chunk/:id/complete
 *
 * Beide Wege landen in `processSampleUpload` - Validierung, Scan ueber den
 * master-player, Ablage in R2 und Metadaten in Supabase sind identisch. Ein
 * zweiter, abweichender Pfad waere genau die Falle, die man spaeter nicht mehr
 * synchron haelt.
 *
 * Multipart-Felder: file (audio/*), kind (sample|recording|stem|sound|voice),
 * name, artist, style, key, bpm, tags (kommagetrennt), type
 * Ablauf: einlesen -> Format/Groesse pruefen -> Scan -> R2 (Supabase-Metadaten)
 *         -> Antwort mit URL.
 *
 * parseMultipartStream und getMasterPlayerUrl bleiben in server.ts: der Parser wird
 * auch von /api/separate-stems gebraucht, die Analyse-URL auch von der /api/master-
 * Familie. Beide werden deshalb gereicht (Referenz bzw. Getter), nicht kopiert.
 * AUDIO_EXT_RE, UPLOAD_KINDS und UPLOAD_MAX_MB wandern mit - sie werden nur hier
 * gebraucht.
 */
import { AudioSample } from '../../src/data/samples';
import { random } from '../../src/utils/random';
import { pushMusicTrackToCloud, pushSampleToCloud, uploadSampleToR2 } from '../cloud.ts';
import { logR2Once, r2ProblemHint, toR2WriteError } from '../r2Health.ts';
import { addLocalSample, assertLocalMediaWritable, listLocalSamples, localMediaStorageHealth, LOCAL_STORAGE_ERROR_CODE, LocalStorageError, readLocalMedia, saveLocalMedia } from '../localMediaStore.ts';
import {
  ChunkUploadError,
  ChunkedUploadStore,
  DEFAULT_CHUNK_SIZE,
  UploadTooLargeError,
  uploadFingerprint,
  isWeakFingerprint,
  validateInitMeta,
  type ChunkUploadMeta,
  createChunkedUploadStore,
  IChunkedUploadStore,
} from '../chunkedUpload.ts';
import { createReconnectableClient, resolveRedisUrl } from '../redisSentinel';
import { base64JsonBody, MemoryBudget } from '../uploadMemory.ts';
import express from 'express';
import type { Express } from 'express';

/** Von server.ts gereichte Abhaengigkeiten (siehe Modul-Kommentar). */
export interface UploadDeps {
  getMasterPlayerUrl: () => string;
  parseMultipartStream: (req: import('http').IncomingMessage, maxFileBytes: number) => Promise<{ fields: Record<string, string>; files: { name: string; filename: string; contentType: string; data: Buffer }[] }>;
}

const UPLOAD_MAX_MB = Number(process.env.UPLOAD_MAX_MB || 250);
/** Der master-player nimmt höchstens 64 MB JSON an (`MAX_INPUT_BYTES`); Base64 macht ein Drittel mehr daraus. */
const ANALYZE_MAX_BYTES = 47 * 1024 * 1024;
/** Gleichzeitig im Speicher gehaltene Uploads (acht zu 32 MB); weitere warten. */
const uploadMemory = new MemoryBudget(256 * 1024 * 1024);
const UPLOAD_KINDS = new Set(['sample', 'recording', 'stem', 'sound', 'voice', 'music']);
const AUDIO_EXT_RE = /\.(wav|mp3|flac|ogg|oga|opus|weba|m4a|aac|aiff|aif|mid)$/i;

/** Magic-Bytes. Content-Type allein reicht nicht. */
export function hasAudioMagic(data: Buffer): boolean {
  if (data.length < 4) return false;
  const head = data.subarray(0, 12);
  const ascii = head.toString('ascii');
  if (ascii.startsWith('RIFF') && data.length >= 12 && data.subarray(8, 12).toString('ascii') === 'WAVE') return true;
  if (ascii.startsWith('fLaC')) return true;
  if (ascii.startsWith('OggS')) return true;
  if (ascii.startsWith('ID3')) return true;
  if (ascii.startsWith('FORM') && data.length >= 12 && /AIFF|AIFC/.test(data.subarray(8, 12).toString('ascii'))) return true;
  if (ascii.startsWith('MThd')) return true;
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true; // WebM/EBML
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return true; // MP3/AAC frame sync
  if (ascii.includes('ftyp')) return true; // M4A/MP4
  return false;
}

/** Scan-Policy bei Player-Ausfall: 'best-effort' (Default), 'reject', 'quarantine'. */
const UPLOAD_SCAN_POLICY = (process.env.UPLOAD_SCAN_POLICY || 'best-effort').toLowerCase();
const SCAN_POLICIES = new Set(['best-effort', 'reject', 'quarantine']);
if (!SCAN_POLICIES.has(UPLOAD_SCAN_POLICY)) {
  console.warn(`[upload] Ungültige UPLOAD_SCAN_POLICY="${UPLOAD_SCAN_POLICY}", verwende 'best-effort'`);
}

/**
 * Erlaubte Audio-Endungen -> MIME-Typ.
 *
 * SEC-P2-004 / Angriff 5, LIVE BELEGT AM 2026-09-24:
 * Vorher kam der Content-Type beim Ablegen aus der Anfrage
 * (`input.contentType`). Eine Datei namens `harmlos.mp3` mit HTML-Inhalt und
 * `Content-Type: text/html` passierte die Whitelist (die Endung allein genuegt),
 * wurde in R2 mit genau diesem Typ gespeichert und ueber die oeffentliche
 * R2-Adresse als `text/html` ausgeliefert - gemessen: HTTP 200,
 * `Content-Type: text/html`, HTML-Rumpf unveraendert. Ohne `nosniff`, weil R2
 * unseren Kopf nicht setzt. Damit liess sich beliebiges HTML/JS unter der
 * R2-Adresse des Projekts ablegen.
 *
 * Deshalb wird der Typ jetzt SERVERSEITIG aus der Endung abgeleitet. Der
 * Client-Wert wird nicht mehr verwendet; im Zweifel gilt
 * `application/octet-stream`, nicht eine ausfuehrbare Kategorie.
 */
const AUDIO_MIME_BY_EXT: Record<string, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  weba: 'audio/webm',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
  // J3: MIDI-Takes aus recordMONK („Letzte 60 s übernehmen") liegen neben dem Audio in der Bibliothek.
  mid: 'audio/midi',
};

/**
 * Die Endung aus einem Dateinamen - verankert am ENDE und auf alphanumerische
 * Zeichen begrenzt.
 *
 * Warum das sicherheitsrelevant ist (Angriff 5): aus dieser Endung entsteht der
 * MIME-Typ, mit dem die Datei spaeter ausgeliefert wird. Wuerde hier der erste
 * Punkt oder der ganze Rest genommen, koennte `harmlos.html.mp3` einen falschen
 * Typ ergeben. Der Anker `$` sorgt dafuer, dass nur das LETZTE Segment zaehlt;
 * `harmlos.html.mp3` ergibt also `mp3`, `harmlos.mp3.html` ergibt `html` und
 * damit keinen Audio-Typ.
 */
export function audioExtFromFilename(name: string): string {
  return (String(name || '').match(/\.([a-zA-Z0-9]+)$/)?.[1] ?? '').toLowerCase();
}

/** Ableitung des MIME-Typs aus der Endung - die einzige zugelassene Quelle. */
export function audioMimeForExt(ext: string): string {
  const key = String(ext || '').replace(/^\./, '').toLowerCase();
  return AUDIO_MIME_BY_EXT[key] ?? 'application/octet-stream';
}

/** Prüft Magic Bytes am Anfang der Datei gegen erlaubte Audio-Formate. */
export function validateAudioMagicBytes(data: Buffer, filename: string): { ok: boolean; mime?: string; error?: string } {
  if (data.length < 12) return { ok: false, error: 'Datei zu klein für Magic-Byte-Prüfung.' };
  const ext = audioExtFromFilename(filename).toLowerCase();
  // WAV: RIFF....WAVE
  if (ext === 'wav') {
    if (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
        data[8] === 0x57 && data[9] === 0x41 && data[10] === 0x56 && data[11] === 0x45) {
      return { ok: true, mime: 'audio/wav' };
    }
    return { ok: false, error: 'Kein gültiges WAV (RIFF/WAVE-Magic-Bytes fehlen).' };
  }
  // MP3: ID3 oder MPEG Frame Sync (0xFF 0xFB/0xF3/0xF2)
  if (ext === 'mp3') {
    const hasId3 = data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33;
    const hasMpegSync = data[0] === 0xFF && (data[1] & 0xE0) === 0xE0;
    if (hasId3 || hasMpegSync) return { ok: true, mime: 'audio/mpeg' };
    return { ok: false, error: 'Kein gültiges MP3 (ID3-Tag oder MPEG-Sync fehlt).' };
  }
  // FLAC: fLaC
  if (ext === 'flac') {
    if (data[0] === 0x66 && data[1] === 0x4C && data[2] === 0x61 && data[3] === 0x43) {
      return { ok: true, mime: 'audio/flac' };
    }
    return { ok: false, error: 'Kein gültiges FLAC (fLaC-Magic fehlt).' };
  }
  // OGG/OGA/OPUS: OggS
  if (ext === 'ogg' || ext === 'oga' || ext === 'opus') {
    if (data[0] === 0x4F && data[1] === 0x67 && data[2] === 0x67 && data[3] === 0x53) {
      return { ok: true, mime: ext === 'opus' ? 'audio/ogg' : 'audio/ogg' };
    }
    return { ok: false, error: 'Kein gültiges OGG/Opus (OggS-Magic fehlt).' };
  }
  // WEBM/WEBA: EBML (1A 45 DF A3) - WebM ist EBML-basiert
  if (ext === 'webm' || ext === 'weba') {
    if (data[0] === 0x1A && data[1] === 0x45 && data[2] === 0xDF && data[3] === 0xA3) {
      return { ok: true, mime: 'audio/webm' };
    }
    return { ok: false, error: 'Kein gültiges WebM (EBML-Magic fehlt).' };
  }
  // M4A/AAC: ftyp (MP4 Container) - Offset 4: 'ftyp'
  if (ext === 'm4a' || ext === 'aac') {
    if (data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
      return { ok: true, mime: ext === 'm4a' ? 'audio/mp4' : 'audio/aac' };
    }
    return { ok: false, error: 'Kein gültiges M4A/AAC (ftyp-Box fehlt).' };
  }
  // AIFF/AIF: FORM....AIFF
  if (ext === 'aiff' || ext === 'aif') {
    if (data[0] === 0x46 && data[1] === 0x4F && data[2] === 0x52 && data[3] === 0x4D &&
        data[8] === 0x41 && data[9] === 0x49 && data[10] === 0x46 && data[11] === 0x46) {
      return { ok: true, mime: 'audio/aiff' };
    }
    return { ok: false, error: 'Kein gültiges AIFF (FORM/AIFF-Magic fehlt).' };
  }
  // MIDI: MThd
  if (ext === 'mid') {
    if (data[0] === 0x4D && data[1] === 0x54 && data[2] === 0x68 && data[3] === 0x64) {
      return { ok: true, mime: 'audio/midi' };
    }
    return { ok: false, error: 'Kein gültiges MIDI (MThd-Magic fehlt).' };
  }
  // Unbekannte Endung: nicht prüfen, aber auch nicht erlauben
  return { ok: false, error: `Unbekanntes Audio-Format: .${ext}` };
}

/** Ergebnis der gemeinsamen Verarbeitung - beide Transportwege antworten damit. */
export interface SampleUploadResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

/**
 * INFRA-2026-11-06-001: eigener Fehlercode für die LOKALE Ablage.
 *
 * Vorher lief ein `EACCES` aus `saveLocalMedia` (read-only Container ohne
 * Volume für /app/data/uploads) durch den R2-Zweig und wurde als
 * `502 r2-write-failed` gemeldet – der Betreiber suchte den Fehler bei
 * Cloudflare statt im Container. 503 = Ablage aktuell nicht beschreibbar
 * (Betriebs-/Konfigurationsfehler, nach Behebung sofort wieder gut),
 * 500 = unerwarteter Schreib-/Lesefehler des Dateisystems.
 */
function localStorageFailureBody(error: LocalStorageError): SampleUploadResult {
  return {
    httpStatus: error.problem === 'dir-unwritable' ? 503 : 500,
    body: {
      status: 'error',
      code: LOCAL_STORAGE_ERROR_CODE,
      reason: error.problem,
      storage: { kind: 'server' },
      degraded: true,
      hint: error.hint,
      message: `Upload fehlgeschlagen: ${error.message}`,
    },
  };
}

/**
 * Die EINE Verarbeitung eines vollstaendigen Uploads: validieren -> scannen ->
 * R2 -> Supabase. Wird von multipart UND Chunk-Abschluss benutzt, damit beide
 * Wege nicht auseinanderlaufen koennen.
 */
export async function processSampleUpload(
  input: { data: Buffer; filename: string; contentType?: string; fields: Record<string, string> },
  deps: Pick<UploadDeps, 'getMasterPlayerUrl'>,
): Promise<SampleUploadResult> {
  const { data } = input;
  const fields = input.fields ?? {};

  // --- Validierung ---
  const ext = audioExtFromFilename(input.filename);
  if (!AUDIO_EXT_RE.test(input.filename)) {
    return {
      httpStatus: 415,
      body: { status: 'error', message: `Nicht unterstütztes Audio-Format (.${ext || '?'}). Erlaubt: wav/mp3/flac/ogg/oga/opus/weba/m4a/aac/aiff/mid.` },
    };
  }
  if (!hasAudioMagic(data)) {
    return {
      httpStatus: 415,
      body: { status: 'error', code: 'MAGIC_MISMATCH', message: 'Dateiinhalt entspricht keinem unterstützten Audio-Format.' },
    };
  }
  if (data.length === 0) {
    return { httpStatus: 400, body: { status: 'error', message: 'Leere Datei.' } };
  }
  // Magic-Byte-Prüfung: Dateiinhalt muss zur Endung passen (Angriff 5 / U-1).
  const magic = validateAudioMagicBytes(data, input.filename);
  if (!magic.ok) {
    return { httpStatus: 415, body: { status: 'error', message: magic.error ?? 'Ungültiges Audio-Format (Magic Bytes).' } };
  }
  if (data.length > UPLOAD_MAX_MB * 1024 * 1024) {
    return { httpStatus: 413, body: { status: 'error', message: `Upload zu groß (max. ${UPLOAD_MAX_MB} MB).` } };
  }

  const kind = UPLOAD_KINDS.has(fields.kind) ? fields.kind : 'sample';
  if (kind === 'music' && ext === 'mid') return { httpStatus: 415, body: { status: 'error', message: 'MIDI-Dateien enthalten keinen Ton und lassen sich nicht auflegen.' } };
  const name = (fields.name || input.filename.replace(/\.[^.]+$/, '')).trim().slice(0, 200) || 'Upload';
  const tags = (fields.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const bpm = Number(fields.bpm);
  const style = (fields.style || '').trim();
  const artist = (fields.artist || '').trim().slice(0, 200);
  const key = (fields.key || '').trim();
  const type = (fields.type || kind).trim();

  // --- Scan (Policy: UPLOAD_SCAN_POLICY) ---
  let scan: any = null;
  let scanFailed = false;
  // Ganze Lieder nicht: so viel Base64 an den Player zu schicken bremst den Main-Mix. Dateien über
  // seinem Limit auch nicht, er lehnt sie ohnehin ab.
  if (kind !== 'music' && data.length <= ANALYZE_MAX_BYTES) try {
    const scanResp = await fetch(deps.getMasterPlayerUrl() + '/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: base64JsonBody(data),
      // Ein hängender Player darf keinen Upload (und damit das Speicherbudget) festhalten.
      signal: AbortSignal.timeout(60_000),
    });
    if (scanResp.ok) scan = await scanResp.json();
    else scanFailed = true;
  } catch {
    scanFailed = true;
  }
  // U-2: Scan-Policy bei Player-Ausfall
  if (scanFailed) {
    if (UPLOAD_SCAN_POLICY === 'reject') {
      return { httpStatus: 503, body: { status: 'error', message: 'Scan fehlgeschlagen (master-player nicht erreichbar) – Upload abgelehnt (UPLOAD_SCAN_POLICY=reject).' } };
    }
    if (UPLOAD_SCAN_POLICY === 'quarantine') {
      // Quarantäne: Datei ablegen, aber als ungeprüft markieren
      // (wird in der Ablage unten über 'scan: null' signalisiert; Betreiber kann später nachscannen)
      console.warn(`[upload] Scan fehlgeschlagen – Datei in Quarantäne (UPLOAD_SCAN_POLICY=quarantine): ${input.filename}`);
    }
    // best-effort: stillschweigend fortfahren ohne Scan-Daten
  }

  // --- Ablage: Audio nach R2, Metadaten nach Supabase ---
  const safeName = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100) || 'audio';
  const objectKey = `uploads/${kind === 'music' ? 'music' : `${kind}s`}/${Date.now()}-${safeName}.${ext || 'wav'}`;
  // Der Typ kommt aus der Endung, NICHT aus der Anfrage (Angriff 5).
  // Betreiber 2026-10-06: nichts auf den Geräten – ohne R2 legt der SERVER die
  // Datei selbst ab (data/uploads), statt den Client lokal speichern zu lassen.
  let uploaded: { url: string };
  let storageKind: 'r2' | 'server' = 'r2';
  try {
    uploaded = await uploadSampleToR2(objectKey, data, audioMimeForExt(ext));
  } catch (e) {
    const writeError = toR2WriteError(e);
    if (writeError.problem !== 'not-configured' && writeError.problem !== 'bucket-missing') throw e;
    logR2Once('upload:server-storage', '[upload] R2 nicht eingerichtet – Audio wird auf dem Server abgelegt (data/uploads).', 'warn');
    // INFRA-2026-11-06-001: lokale Schreibfehler bekommen einen eigenen
    // Fehlercode; sie sind KEIN R2-Fehler (read-only Container, Rechte).
    try {
      uploaded = await saveLocalMedia(objectKey, data);
    } catch (localError) {
      if (localError instanceof LocalStorageError) return localStorageFailureBody(localError);
      throw localError;
    }
    storageKind = 'server';
  }

  const sampleId = `${kind}-${Date.now().toString(36)}-${random().toString(36).slice(2, 7)}`;
  const category: AudioSample['category'] = kind === 'voice' || kind === 'recording' ? 'highs' : 'mids';
  const sample: AudioSample = {
    id: sampleId,
    name,
    category,
    type,
    url: uploaded.url,
    description: `Upload (${kind}) – gescannt am ${new Date().toISOString()}`,
    tags: [...tags, kind],
    parameters: kind === 'music' ? ({ artist, duration: Number(fields.duration) || 0 } as unknown as AudioSample['parameters']) : {},
  };
  // Eigene Lieder gehören in die Titelliste (Decks, Pultkanäle), nicht zu den Samples.
  const duration = Number(fields.duration);
  const track = kind === 'music'
    ? { id: sampleId, name, artist: artist || 'Unknown', url: uploaded.url, ...(Number.isFinite(bpm) && bpm > 0 ? { bpm } : {}), ...(duration > 0 && duration < 86_400 ? { duration_seconds: duration } : {}) }
    : null;
  if (track && storageKind === 'r2') {
    const saved = await pushMusicTrackToCloud(track, { key: key || null, style: style || null, tags: ['upload'], duration_seconds: track.duration_seconds ?? null });
    if (!saved.ok) return { httpStatus: 502, body: { status: 'error', message: 'Titelliste nicht aktualisiert: ' + (saved.error ?? 'unbekannt') } };
    return { httpStatus: 200, body: { status: 'ok', track, storage: uploaded } };
  }
  if (storageKind === 'server') {
    try {
      await addLocalSample({ ...sample, url: uploaded.url, tags: sample.tags ?? [], parameters: sample.parameters ?? {}, description: sample.description ?? '', createdAt: new Date().toISOString() });
    } catch (localError) {
      // Datei liegt bereits, der Bibliothekseintrag nicht – klar melden statt
      // 200 mit stillem Verlust des Eintrags.
      if (localError instanceof LocalStorageError) return localStorageFailureBody(localError);
      throw localError;
    }
    return {
      httpStatus: 200,
      body: { status: 'ok', sample, ...(track ? { track } : {}), scan, storage: { ...uploaded, kind: 'server' } },
    };
  }
  const db = await pushSampleToCloud(sample, {
    kind,
    artist: artist || null,
    style: style || null,
    key: key || null,
    bpm: Number.isFinite(bpm) ? bpm : null,
    duration_seconds: scan?.duration ?? null,
    sample_rate: scan?.sampleRate ?? null,
    lufs: scan?.lufs ?? null,
    file_size: data.length,
  });

  if (!db.ok) {
    return {
      httpStatus: 502,
      body: { status: 'error', message: 'Supabase-Ablage fehlgeschlagen: ' + (db.error ?? 'unbekannt'), sample, scan, storage: uploaded },
    };
  }

  return {
    httpStatus: 200,
    body: {
      status: 'ok',
      sample,
      meta: {
        kind,
        artist: artist || null,
        style: style || null,
        key: key || null,
        bpm: Number.isFinite(bpm) ? bpm : null,
      },
      scan,
      storage: uploaded,
      db,
    },
  };
}

export async function registerUploadRoutes(app: Express, deps: UploadDeps): Promise<void> {
  const { getMasterPlayerUrl, parseMultipartStream } = deps;

  // U-5: Shared Chunk Store (Redis/DB) für Multi-Instance-Operation
  // Wenn REDIS_URL gesetzt ist, Redis-Store verwenden, sonst Memory-Store
  let chunkStore: IChunkedUploadStore;
  const redisUrl = await resolveRedisUrl();
  if (redisUrl) {
    const { createChunkedUploadStore } = await import('../chunkedUpload.ts');
    const reconnectableClient = createReconnectableClient();
    // Der Client verbindet sich automatisch beim ersten Zugriff
    chunkStore = await createChunkedUploadStore({
      redisClient: reconnectableClient.client,
      maxBytes: UPLOAD_MAX_MB * 1024 * 1024,
    });
  } else {
    const { createChunkedUploadStore } = await import('../chunkedUpload.ts');
    chunkStore = await createChunkedUploadStore({
      maxBytes: UPLOAD_MAX_MB * 1024 * 1024,
    });
  }

  const maxBytes = UPLOAD_MAX_MB * 1024 * 1024;

  // INFRA-2026-11-06-001: Startup-Check der lokalen Ablage. Ein read-only
  // Container ohne Volume für /app/data/uploads scheitert sonst erst beim
  // ersten Upload – und dort früher als irreführendes `r2-write-failed`.
  // Bewusst asynchron und nicht-blockierend: der Server startet auch mit
  // kaputter Ablage (R2-Betrieb braucht sie nicht), aber der Zustand steht
  // sofort und einmalig klar im Log.
  void assertLocalMediaWritable().then(() => {
    /* beschreibbar: kein Log-Rauschen bei jedem Start */
  }).catch((error: unknown) => {
    if (error instanceof LocalStorageError) {
      console.error(`[media] Server-Ablage NICHT beschreibbar – ${error.message}`);
      return;
    }
    /* Health-Check ist Hinweis, kein Startkriterium */
  });

  // Server-Ablage (ohne R2): Abruf der Datei und Liste für die Bibliothek.
  // no-store: Audio wird auch nicht im Browser-Cache der Geräte gehalten.
  app.get('/api/media/uploads/:file', async (req, res) => {
    const file = String(req.params.file ?? '');
    try {
      const data = await readLocalMedia(file);
      if (!data) return res.status(404).end();
      res.setHeader('Content-Type', audioMimeForExt(audioExtFromFilename(file)));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(data);
    } catch (localError) {
      if (!(localError instanceof LocalStorageError)) throw localError;
      const failure = localStorageFailureBody(localError);
      return res.status(failure.httpStatus).json(failure.body);
    }
  });
  app.get('/api/library/uploads', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // INFRA-2026-11-06-001: Früher log diese Route `{status:'ok', samples: []}`,
    // wenn der Index kaputt oder unlesbar war – die Bibliothek sah leer aus,
    // obwohl Uploads existierten. Jetzt: Fehler mit eigenem Code.
    const health = await localMediaStorageHealth({ maxAgeMs: 10_000 }).catch(() => null);
    try {
      const samples = await listLocalSamples();
      return res.json({
        status: 'ok',
        samples,
        storage: { kind: 'server', ok: health?.ok ?? true, writable: health?.writable ?? true, dir: health?.dir },
      });
    } catch (localError) {
      if (!(localError instanceof LocalStorageError)) throw localError;
      const failure = localStorageFailureBody(localError);
      return res.status(failure.httpStatus).json({
        status: 'error',
        samples: null,
        ...failure.body,
        storage: { kind: 'server', ok: false, writable: health?.writable ?? false, dir: localError.mediaDir },
      });
    }
  });

  app.post('/api/upload/sample', async (req, res) => {
    if (!req.is('multipart/form-data')) {
      return res.status(415).json({ status: 'error', message: 'Erwartet multipart/form-data mit Feld "file".' });
    }
    let release = () => {};
    const gone = new AbortController();
    try {
      res.once('close', () => gone.abort());
      release = await uploadMemory.acquire(Math.min(Number(req.headers['content-length']) || maxBytes, maxBytes), gone.signal);
      // P-2/P-8: Streaming-Parser mit Limit – bricht zu große Uploads WÄHREND
      // des Lesens ab, statt erst nach Buffer.concat zu prüfen.
      const { fields, files } = await parseMultipartStream(req, maxBytes);
      const file = files[0];
      if (!file) return res.status(400).json({ status: 'error', message: 'Kein Datei-Feld "file" gefunden.' });

      const result = await processSampleUpload(
        { data: file.data, filename: file.filename, contentType: file.contentType, fields },
        { getMasterPlayerUrl },
      );
      return res.status(result.httpStatus).json(result.body);
    } catch (e) {
      // FIX F2: Der Live-Befund war `POST /api/upload/sample` → HTTP 500 mit dem
      // rohen SDK-Text „SignatureDoesNotMatch“. Die Ursache wird jetzt
      // klassifiziert: 503 = nicht konfiguriert (Client arbeitet lokal weiter),
      // 502 = konfiguriert, aber der Schreibzugriff scheitert (z. B. Signatur).
      if (gone.signal.aborted) return; // Sender weg, während er auf Platz wartete.
      // INFRA-2026-11-06-001: lokale Ablagefehler NIE als R2-Fehler ausgeben.
      if (e instanceof LocalStorageError) {
        const failure = localStorageFailureBody(e);
        return res.status(failure.httpStatus).json(failure.body);
      }
      if (e instanceof UploadTooLargeError) {
        return res.status(413).json({ status: 'error', code: 'UPLOAD_TOO_LARGE', message: e.message });
      }
      const writeError = toR2WriteError(e);
      const unconfigured = writeError.problem === 'not-configured' || writeError.problem === 'bucket-missing';
      if (unconfigured) {
        logR2Once('upload:not-configured', `[upload] /api/upload/sample ohne R2-Konfiguration: ${writeError.message}`, 'warn');
      } else {
        logR2Once(
          `upload:${writeError.problem}`,
          `[upload] /api/upload/sample fehlgeschlagen [${writeError.problem}]: ${writeError.message}. ${r2ProblemHint(writeError.problem)}`,
        );
      }
      return res.status(unconfigured ? 503 : 502).json({
        status: 'error',
        error: unconfigured ? 'r2-not-configured' : 'r2-write-failed',
        reason: writeError.problem,
        degraded: true,
        hint: r2ProblemHint(writeError.problem),
        message: `Upload fehlgeschlagen: ${writeError.message}`,
      });
    } finally {
      release();
    }
  });

  /* ==================================================================
   * FEAT-P3-003: Chunk-Upload mit Wiederaufnahme
   * ================================================================== */

  const chunkErrorStatus = (error: unknown): number => {
    if (!(error instanceof ChunkUploadError)) return 500;
    if (error.code === 'UNKNOWN_UPLOAD') return 404;
    if (error.code === 'CHUNK_OUT_OF_RANGE' || error.code === 'CHUNK_TOO_LARGE'
      || error.code === 'CHUNK_SIZE_MISMATCH' || error.code === 'INVALID_META') return 400;
    if (error.code === 'INCOMPLETE' || error.code === 'SIZE_MISMATCH') return 409;
    return 500;
  };

  const errorBody = (error: unknown, code: string) => ({
    status: 'error',
    code: error instanceof ChunkUploadError ? error.code : code,
    message: (error as Error).message,
  });

  // Sitzung anlegen ODER eine abgebrochene mit gleichem Fingerabdruck fortsetzen.
  app.post('/api/upload/chunk/init', express.json({ limit: '256kb' }), async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const { filename, size, chunkSize } = validateInitMeta({
        filename: body.filename,
        size: body.size,
        chunkSize: body.chunkSize ?? DEFAULT_CHUNK_SIZE,
        maxBytes,
      });
      const fields = (body.fields && typeof body.fields === 'object' ? body.fields : {}) as Record<string, string>;
      const lastModified = Number(body.lastModified);
      const contentFingerprint = typeof body.contentFingerprint === 'string' ? body.contentFingerprint.trim() : '';
      let fingerprint: string;
      if (contentFingerprint.length >= 8) {
        fingerprint = uploadFingerprint(`${filename}|${contentFingerprint}`, size, Number.isFinite(lastModified) ? lastModified : 0);
      } else if (Number.isFinite(lastModified) && lastModified > 0) {
        fingerprint = uploadFingerprint(filename, size, lastModified);
      } else if (typeof body.fingerprint === 'string' && body.fingerprint.length >= 8 && !isWeakFingerprint(filename, size, body.fingerprint)) {
        fingerprint = body.fingerprint;
      } else {
        // Schwach (nur Name+Größe): neue Sitzung, kein Resume.
        fingerprint = uploadFingerprint(filename, size, 0);
      }
      const { status } = await chunkStore.init({
        filename,
        size,
        chunkSize,
        contentType: typeof body.contentType === 'string' ? body.contentType : undefined,
        fields,
        fingerprint,
      });
      return res.json({ status: 'ok', ...status, fingerprint, maxBytes });
    } catch (error) {
      return res.status(chunkErrorStatus(error)).json(errorBody(error, 'INIT_FAILED'));
    }
  });

  // Status: was liegt vor, was fehlt (= Wiederaufnahmepunkt).
  app.get('/api/upload/chunk/:uploadId', async (req, res) => {
    try {
      const status = await chunkStore.status(String(req.params.uploadId));
      return res.json({ status: 'ok', ...status });
    } catch (error) {
      return res.status(chunkErrorStatus(error)).json(errorBody(error, 'STATUS_FAILED'));
    }
  });

  // Einen Chunk schreiben. Roher Body (kein Multipart) - so kann der Client eine
  // File-Scheibe direkt senden, ohne sie vorher zu base64en.
  app.put(
    '/api/upload/chunk/:uploadId/:index',
    express.raw({ type: ['application/octet-stream', 'audio/*'], limit: '32mb' }),
    async (req, res) => {
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      try {
        const status = await chunkStore.writeChunk(
          String(req.params.uploadId),
          Number(req.params.index),
          data,
        );
        return res.json({ status: 'ok', bytesWritten: data.length, ...status });
      } catch (error) {
        return res.status(chunkErrorStatus(error)).json(errorBody(error, 'CHUNK_FAILED'));
      }
    },
  );

  // Abschluss: zusammensetzen und ueber DIESELBE Pipeline verarbeiten.
  app.post('/api/upload/chunk/:uploadId/complete', async (req, res) => {
    let assembled: { meta: ChunkUploadMeta; data: Uint8Array; sha256: string } | null = null;
    let release = () => {};
    try {
      const { size } = await chunkStore.status(String(req.params.uploadId));
      release = await uploadMemory.acquire(size);
      assembled = await chunkStore.assemble(String(req.params.uploadId));
    } catch (error) {
      release();
      // Unvollstaendig/inkonsistent: kommt gar nicht bis zur Verarbeitung.
      return res.status(chunkErrorStatus(error)).json(errorBody(error, 'COMPLETE_FAILED'));
    }
    const { meta, data, sha256 } = assembled!;
    const expectedSha256 = typeof (req.body as { expectedSha256?: unknown } | undefined)?.expectedSha256 === 'string'
      ? String((req.body as { expectedSha256: string }).expectedSha256).trim().toLowerCase()
      : '';
    if (expectedSha256 && expectedSha256 !== sha256) {
      release();
      return res.status(409).json({
        status: 'error',
        code: 'HASH_MISMATCH',
        message: 'zusammengesetzte Datei stimmt nicht mit expectedSha256 überein',
        chunked: { uploadId: meta.uploadId, bytes: data.length, sha256, expectedSha256, cleanedUp: false },
      });
    }
    try {
      const result = await processSampleUpload(
        { data: Buffer.from(data), filename: meta.filename, contentType: meta.contentType, fields: meta.fields },
        { getMasterPlayerUrl },
      );
      // Erst NACH erfolgreicher Verarbeitung aufraeumen: scheitert die Ablage
      // (z. B. R2), bleibt die zusammengesetzte Datei fuer einen erneuten Versuch.
      const cleanedUp = result.httpStatus === 200;
      if (cleanedUp) await chunkStore.discard(meta.uploadId);
      return res.status(result.httpStatus).json({
        ...result.body,
        chunked: { uploadId: meta.uploadId, bytes: data.length, sha256, cleanedUp },
      });
    } catch (error) {
      // Die Datei war vollstaendig (sha256 ist berechnet), erst die Verarbeitung
      // scheiterte. Die Pruefsumme geht mit raus: der Client kann damit belegen,
      // was der Server zusammengesetzt hat, und ein Retry ist moeglich.
      return res.status(500).json({
        ...errorBody(error, 'PIPELINE_FAILED'),
        chunked: { uploadId: meta.uploadId, bytes: data.length, sha256, cleanedUp: false },
      });
    } finally {
      release();
    }
  });
}
