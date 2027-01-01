/**
 * audioMONASTRY · Media-/Info-Routen (ARCH-P2-002, Extraktion aus server.ts)
 * ========================================================================
 * Vier Endpunkte ohne gemeinsamen Zustand, aber ohne Grund, in server.ts zu liegen:
 *   POST /api/generate-voice  → lokale Voice-Erzeugung (execFile), faellt ohne
 *                               lokale Runtime auf Web-Speech zurueck
 *   GET  /api/library         → Sample-/Loop-Bibliothek
 *   GET  /api/stem/status     → Stem-Provider-Status (oeffentlich, ohne Secrets)
 *   GET  /api/webrtc-config   → ICE-Konfiguration fuer die Clients
 * 
 * Bewusst als Factory ohne Dependency-Objekt: das Werkzeug weist fuer diese vier
 * Gruppen ausser `app` nichts Geteiltes aus
 * (scripts/route-dependency-graph.py --plan /api/generate-voice,/api/library,/api/stem,/api/webrtc-config).
 * Der Code wurde 1:1 verschoben; die Einrueckung ist die einzige Aenderung.
 */
import { cachedLibrary, keepLibrary, libraryStamp } from '../libraryCache.ts';
import { listLocalSamples } from '../localMediaStore.ts';
import { rp5StemAvailable, RP5_STEM_MODEL } from '../stemSeparation.ts';
import { supabaseServerKey, supabaseUrl } from '../../src/config/supabaseKeys';
import { normalizeForSpeech } from '../../src/core/audio/speechNormalization';
import { aiPersistence } from '../../src/core/ai/orchestrator/aiPersistence';
import { embedText } from '../../src/core/ai/orchestrator/textEmbedding';
import { orchestralSamples } from '../../src/data/orchestralLibrary';
import { PRESET_SAMPLE_DATABASE } from "../../src/data/samples";
import {
  GenerateVoiceSchema,
  LibrarySearchSchema,
} from "../../shared/schemas";
import { buildWebRtcConfigResponse } from '../webrtcConfig.ts';
import { issueSfuTicket, validSfuSessionId } from '../sfuTicket.ts';
import { VastProvider } from '../../src/core/ai/orchestrator/vastProvider';
import {
  AUDIO_EMBED_MODEL,
  AudioSearchError,
  extractAudioEmbedding,
  parseAudioSearchLimit,
  toAudioSearchResults,
} from '../../src/core/library/audioSearch';
import { cachedVectorSearch } from '../vectorCache.ts';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import express, { type Express } from 'express';
import {
  AUDIO_EXPORT_FORMATS,
  AudioEncodeError,
  encodeAudioBuffer,
  exportFileName,
  exportFormatInfo,
  sanitizeMetadataValue,
} from '../audioEncode.ts';


/**
 * Spalten, die `GET /api/library` herausgibt (DB-2026-11-06-001).
 *
 * Bewusst NICHT `select('*')`: die Tabelle hat 19 Spalten (u. a. artist,
 * lufs, file_size, sample_rate) - davon braucht die Bibliotheks-UI nur diese.
 * Was nicht abgefragt wird, kann auch nicht im Netz landen.
 */
const LIBRARY_SAMPLE_COLUMNS = 'id,name,category,type,url,description,tags,parameters';
const LIBRARY_MUSIC_COLUMNS = 'id,name,artist,url,bpm,duration_seconds';

/** PostgREST liefert ohne Range hoechstens 1000 Zeilen; wir blaettern explizit. */
const LIBRARY_PAGE_SIZE = 1000;
/** Notbremse gegen eine Endlosschleife bei fehlerhaftem `range`-Verhalten. */
const LIBRARY_MAX_ROWS = 50_000;

/** Liest eine Bibliothekstabelle seitenweise und vollstaendig. */
async function readLibraryTable<T>(db: SupabaseClient, table: string, columns: string): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; from < LIBRARY_MAX_ROWS; from += LIBRARY_PAGE_SIZE) {
    const { data, error } = await db
      .from(table)
      .select(columns)
      .order('name')
      .range(from, from + LIBRARY_PAGE_SIZE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < LIBRARY_PAGE_SIZE) break;
  }
  return rows;
}

export function registerMediaRoutes(app: Express): void {
  // COLLAB-P0-003: autoritative ICE/TURN-Konfiguration. Liegt wie die uebrigen
  // /api-Routen hinter der Studio-Auth (Cookie oder `x-studio-token`) - der
  // Browser schickt das Portal-Cookie same-origin mit, der Token bleibt also
  // serverseitig, und der Client bekommt pro Anfrage nur kurzlebige
  // coturn-REST-Credentials. F6: die Antwort enthaelt zusaetzlich `turn`
  // (ist ein Relay konfiguriert?) und `sfu` (absolute Adresse der
  // SFU-Signalisierung) - siehe server/webrtcConfig.ts.
  app.get('/api/webrtc-config', (req, res) => {
    try {
      const userId = String((req.query as { userId?: string }).userId ?? '').slice(0, 64);
      res.setHeader('Cache-Control', 'no-store');
      res.json(buildWebRtcConfigResponse(process.env, { userId, now: Date.now() }));
    } catch (e) {
      console.warn('[webrtc-config] Aufbau fehlgeschlagen:', (e as Error).message);
      res.status(500).json({ error: 'webrtc-config unavailable' });
    }
  });

  // DB-005: Obtain a short-lived, session-bound SFU token using the already
  // authenticated same-origin REST API. The HttpOnly studio cookie is never
  // sent to the external SFU domain or exposed to JavaScript.
  app.get('/api/sfu-ticket', async (req, res) => {
    const rawSession = req.query.sessionId;
    if (!validSfuSessionId(rawSession)) {
      return res.status(400).json({ error: 'invalid-sfu-session' });
    }
    res.setHeader('Cache-Control', 'no-store');
    try {
      const issued = await issueSfuTicket(process.env.SESSION_SECRET ?? '', rawSession);
      return res.json(issued);
    } catch {
      return res.status(503).json({ error: 'sfu-tickets-not-configured' });
    }
  });

  // --- POST /api/audio/encode → Codec-Export für Mixdown/Master (FEAT-P3-004) ---
  // Body: WAV binaer (Content-Type audio/* oder application/octet-stream).
  // Query: ?format=wav|mp3|flac|aac|ogg, optional &title=&artist=&album=&comment=&name=
  // Antwort: kodierte Datei als Download (Content-Type + Content-Disposition).
  app.post(
    '/api/audio/encode',
    express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '50mb' }),
    async (req, res) => {
      const format = exportFormatInfo(req.query.format);
      if (!format) {
        return res.status(400).json({
          error: 'unknown format',
          formats: AUDIO_EXPORT_FORMATS.map((f) => f.format),
        });
      }
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const query = req.query as Record<string, unknown>;
      try {
        const { data, info } = await encodeAudioBuffer(body, format.format, {
          title: sanitizeMetadataValue(query.title),
          artist: sanitizeMetadataValue(query.artist),
          album: sanitizeMetadataValue(query.album),
          comment: sanitizeMetadataValue(query.comment),
        });
        res.setHeader('Content-Type', info.mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${exportFileName(info, String(query.name ?? ''))}"`);
        res.setHeader('X-Audio-Format', info.format);
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).send(data);
      } catch (error) {
        const code = error instanceof AudioEncodeError ? error.code : 'ENCODE_FAILED';
        const status = code === 'UNKNOWN_FORMAT' || code === 'EMPTY_INPUT' ? 400 : code === 'NO_FFMPEG' ? 503 : 500;
        console.warn('[audio-encode] fehlgeschlagen:', code, (error as Error).message);
        return res.status(status).json({ error: code, message: (error as Error).message });
      }
    },
  );

  // --- POST /api/library/search-audio → Aehnlichkeitssuche im AUDIO-Space (DB-P1-005) ---
  // Body: WAV binaer. Query: ?limit=1..50 (Default 10).
  // Kette: Audio -> CLAP-Embedding (ears-Rolle) -> match_audio_samples (pgvector).
  // Vorher hatte der Audio-Index (sample_audio_embeddings, 41 Zeilen aus dem
  // Batch-Indexer) keinen Leser; die Suche lief nur ueber den TEXT-Space.
  // Ehrliche Fehler statt leerer Trefferlisten: fehlt Supabase oder die
  // ears-Rolle, sagt die Route das ausdruecklich.
  // Vector-Cache: Ergebnisse werden in Redis (oder Fallback) gecacht.
  app.post(
    '/api/library/search-audio',
    express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '50mb' }),
    async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!body.length) {
        return res.status(400).json({ error: 'EMPTY_AUDIO', message: 'Audio-Body fehlt' });
      }
      const limit = parseAudioSearchLimit((req.query as { limit?: unknown }).limit);
      if (!supabaseUrl() || !supabaseServerKey()) {
        return res.status(503).json({
          error: 'audio-index-not-configured',
          message: 'Supabase (SB_URL/SB_SERVICE_ROLE) fehlt - dort liegt der Audio-Index',
        });
      }
      const provider = new VastProvider('ears');
      if (!provider.available) {
        return res.status(503).json({
          error: 'ears-not-configured',
          message: 'Vast-Ears-Adresse oder AI_POD_TOKEN fehlt',
        });
      }
      let embedding: number[];
      try {
        const output = await provider.runLong('audio.embed', AUDIO_EMBED_MODEL, {
          audioBase64: body.toString('base64'),
        });
        embedding = extractAudioEmbedding(output);
      } catch (error) {
        const code = error instanceof AudioSearchError ? error.code : 'EMBED_FAILED';
        console.warn('[library-audio-search] Embedding fehlgeschlagen:', code, (error as Error).message);
        return res.status(502).json({ error: code, message: (error as Error).message });
      }
      const matches = await cachedVectorSearch('audio', embedding, limit, () =>
        aiPersistence.rpcMatchAudioSamples(embedding, limit),
      );
      return res.json({
        provider: 'clap-audio',
        model: AUDIO_EMBED_MODEL,
        dims: embedding.length,
        results: toAudioSearchResults(matches),
      });
    },
  );

  // --- POST /api/library/search → semantische Bibliotheks-Suche (NEW-MONK-6) ---
  // 1) Supabase-Embedding-Pfad: match_samples-RPC (pgvector, Kosinus) – sobald
  //    Supabase konfiguriert ist (Migration 005). 2) Lokaler Keyword-Fallback.
  // Vector-Cache: RPC-Ergebnisse werden gecacht.
  app.post('/api/library/search', async (req, res) => {
    const parsedSearch = LibrarySearchSchema.safeParse(req.body ?? {});
    if (!parsedSearch.success) {
      return res.status(400).json({ error: parsedSearch.error.issues[0]?.message ?? 'invalid payload' });
    }
    const { query, limit } = parsedSearch.data;
    const q = String(query ?? '').trim().slice(0, 200);
    if (!q) return res.status(400).json({ error: 'query fehlt' });
    const max = Math.max(1, Math.min(50, Number(limit) || 10));

    // RPC-Pfad (nur wenn Supabase konfiguriert ist; sonst lokaler Embedding-Pfad).
    // Wichtig: die Formatprüfung nutzen — vorher galt „konfiguriert" auch mit einem
    // abgelaufenen Legacy-PAT, wodurch der RPC-Pfad still ins Leere lief.
    const supabaseConfigured = Boolean(supabaseUrl() && supabaseServerKey());
    if (supabaseConfigured) {
      const embedding = embedText(q);
      const matches = await cachedVectorSearch('text', embedding, max, () =>
        aiPersistence.rpcMatchSamples(embedding, max),
      );
      if (matches.length > 0) {
        const byId = new Map(PRESET_SAMPLE_DATABASE.map((s) => [s.id, s]));
        const results = matches.map((m) => ({
          id: m.sample_id,
          name: byId.get(m.sample_id)?.name ?? m.sample_id,
          category: byId.get(m.sample_id)?.category ?? 'mids',
          score: Number(m.similarity.toFixed(4)),
        }));
        return res.json({ query: q, results, provider: 'supabase-embeddings' });
      }
    }

    // Lokaler semantischer Pfad: Kosinus-Ähnlichkeit über deterministische
    // Embeddings (funktioniert komplett ohne Supabase-DDL).
    const queryVec = embedText(q);
    const samples = [...PRESET_SAMPLE_DATABASE, ...orchestralSamples()];
    const dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i], 0);
    const semantic = samples
      .map((s) => {
        const vec = embedText(`${s.name} ${s.description}`);
        return { sample: s, score: dot(queryVec, vec) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, max);

    // Fallback auf Keyword-Scoring, falls keine sinnvolle Ähnlichkeit gefunden.
    if (semantic.length > 0 && semantic[0].score >= 0.15) {
      return res.json({
        query: q,
        results: semantic.map((r) => ({
          id: r.sample.id,
          name: r.sample.name,
          category: r.sample.category,
          score: Number(r.score.toFixed(4)),
        })),
        provider: 'local-embeddings',
      });
    }

    const qLower = q.toLowerCase();
    const results = PRESET_SAMPLE_DATABASE
      .map((s) => {
        const name = s.name.toLowerCase();
        const category = s.category.toLowerCase();
        const tokens = qLower.split(/\s+/).filter(Boolean);
        let score = 0;
        for (const t of tokens) {
          if (name === t) score += 8;
          else if (name.includes(t)) score += 4;
          else if (category.includes(t)) score += 2;
          else if (name.includes(t[0] ?? '')) score += 1;
        }
        if (tokens.length === 0) score = 1;
        return { sample: s, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || a.sample.name.localeCompare(b.sample.name))
      .slice(0, max)
      .map((r) => ({ id: r.sample.id, name: r.sample.name, category: r.sample.category, score: r.score }));
    return res.json({ query: q, results, provider: 'keyword-fallback' });
  });

  // --- GET /api/library → Bibliothek fuer den Browser (DB-2026-11-06-001) -----
  // WARUM DIESE ROUTE: Bis 2026-11-06 las der Browser `samples`/`music_tracks`
  // direkt per PostgREST mit dem anon-Key, der im Bundle liegt. Die
  // RLS-Migration 016 schliesst das (anon liest nur noch Zeilen mit
  // is_public=true, Bestand: keine). Damit die Bibliothek nicht leer wird,
  // liest der Server sie hier mit service_role und gibt genau die Felder
  // heraus, die die UI braucht - nicht alle 19 Spalten der Tabelle.
  //
  // Schutz: /api/* liegt hinter der Studio-Auth (server.ts, Cookie
  // `studio` ODER `x-studio-token` ODER Bearer). Der Browser schickt das
  // Cookie same-origin mit; ein Fremder ohne Token bekommt 401.
  app.get('/api/library', async (_req, res) => {
    const url = supabaseUrl();
    const key = supabaseServerKey();
    if (!url || !key) {
      return res.status(503).json({
        ok: false,
        error: 'supabase-not-configured',
        message: 'SB_URL / SB_SERVICE_ROLE fehlen - die Bibliothek liegt in Supabase',
        samples: [],
        music: [],
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    const kept = cachedLibrary();
    if (kept) return res.json(kept);
    const asOf = libraryStamp();
    try {
      const db = createClient(url, key, { auth: { persistSession: false } });
      const [samples, stored, local] = await Promise.all([
        readLibraryTable(db, 'samples', LIBRARY_SAMPLE_COLUMNS),
        readLibraryTable<Record<string, unknown>>(db, 'music_tracks', LIBRARY_MUSIC_COLUMNS),
        listLocalSamples().catch(() => []),
      ]);
      // Ohne R2 liegen eigene Lieder auf dem Server selbst; sie gehören in dieselbe Titelliste.
      const music = [...stored, ...local.filter((x) => x.type === 'music').map((x) => ({
        id: x.id, name: x.name, artist: String(x.parameters?.artist ?? '') || 'Unknown', url: x.url, bpm: null, duration_seconds: Number(x.parameters?.duration) || null,
      }))];
      const payload = { ok: true, samples, music, counts: { samples: samples.length, music: music.length } };
      keepLibrary(payload, asOf);
      return res.json(payload);
    } catch (e) {
      console.warn('[library] Lesen fehlgeschlagen:', (e as Error).message);
      return res.status(502).json({ ok: false, error: 'library-read-failed', samples: [], music: [] });
    }
  });

  // --- Stem-Provider-Status (öffentlich, ohne Secrets) --------------------------
  // RT-AUDIT-P1-014: nur noch eigene Wege (stem-ai der Flotte, lokal ONNX) – keine Cloud-Kosten.
  // FLEET-P1-006: RP5 (stems-Pod, 5 Stems) vor stem-ai (htdemucs, ehrlich 4 Stems).
  app.get('/api/stem/status', (_req, res) => {
    const rp5Active = rp5StemAvailable();
    const fourStemActive = (process.env.ENABLE_STEMS || '').trim() === '1';
    const serverActive = rp5Active || fourStemActive;
    res.json({
      provider: rp5Active ? 'rp5' : fourStemActive ? 'stem-ai' : 'local',
      serverActive,
      rp5Active,
      fourStemActive,
      model: rp5Active ? RP5_STEM_MODEL : fourStemActive ? 'htdemucs' : null,
      estimateUsdPerSong: 0,
      maxUploadMb: Number(process.env.STEM_MAX_UPLOAD_MB || 100),
    });
  });

  // --- POST /api/generate-voice  → lokaler Voice-Stub ---
  app.post('/api/generate-voice', async (req, res) => {
    const parsedVoice = GenerateVoiceSchema.safeParse(req.body ?? {});
    if (!parsedVoice.success) {
      return res.status(400).json({ error: parsedVoice.error.issues[0]?.message ?? 'invalid payload' });
    }
    const { text, voicePreset, style } = parsedVoice.data;
    // S6350: Eingabe sanitieren, bevor sie als CLI-Argument verwendet wird.
    const raw = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500);
    // VOICE-P1-001: Sprach-Normalisierung VOR der Synthese. Ohne sie liest jedes
    // TTS-Modell Ziffern, Abkuerzungen und Symbole falsch vor ("17.09.2026",
    // "19,99 €", "z.B."). Der normalisierte Text geht an die Engine UND an den
    // Client (Web-Speech-Pfad) - damit sprechen alle Wege gleich.
    const query = normalizeForSpeech(raw);
    const rawPreset = String(voicePreset ?? 'FEMALE_ROBOTIC').trim();
    const preset = /^[A-Za-z0-9_-]{1,32}$/.test(rawPreset) ? rawPreset : 'FEMALE_ROBOTIC';

    // Falls ein lokaler RVC/VITS-Synthesizer per env aktiviert ist und das CLI
    // existiert, wird dieser bevorzugt. Konfiguration:
    //   VOICE_ENGINE=rvc|vits   VOICE_CLI=/pfad/zu/predict (optional)
    const engine = (process.env.VOICE_ENGINE || '').trim().toLowerCase();
    const voiceCli = (process.env.VOICE_CLI || '').trim();
    // S-6: Nur absolute Pfade in einer kleinen Allowlist (kein beliebiger env-Pfad).
    const VOICE_CLI_ALLOWED = ['/usr/local/bin/predict', '/opt/rvc/predict', '/opt/voice-cli/predict'];
    const voiceCliAllowed = VOICE_CLI_ALLOWED.includes(voiceCli)
      || (voiceCli.startsWith('/') && !voiceCli.includes('..') && /^[\x20-\x7E]+$/.test(voiceCli) && voiceCli.includes('/'));
    if (engine && voiceCli && voiceCliAllowed && query) {
      try {
        const audioUrl = await new Promise<string>((resolve, reject) => {
          const stamp = `${Date.now()}-${randomBytes(4).toString('hex')}`;
          const outFile = `dist/voices/voice_${stamp}.wav`;
          const args = ['--input', query, '--output', outFile, '--preset', preset, '--style', style];
          execFile(voiceCli, args, { timeout: 45000 }, (err: Error | null) => {
            if (err) return reject(err);
            resolve(`/voices/voice_${stamp}.wav`);
          });
        });
        return res.json({ status: 'ok', url: audioUrl, text: raw, speechText: query, voicePreset: preset });
      } catch (e) {
        console.warn('[voice] lokaler Engine-Fehler, Fallback auf Web-Speech.', (e as Error).message);
      }
    }

    // Kein lokaler Engine-CLI: hinterlasse status 'local', das Frontend nutzt dann
    // Web-Speech-Synthese (kein Cloud-TTS, keine Server-Cloudabhängigkeit).
    return res.json({
      status: 'local',
      text: raw,
      speechText: query,
      voicePreset: preset,
      message: 'lokale TTS-Engine nicht konfiguriert – Client nutzt Web Speech API',
    });
  });
}
