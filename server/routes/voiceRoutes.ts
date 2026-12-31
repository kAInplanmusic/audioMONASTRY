/**
 * audioMONASTRY · Voice-Routen (ARCH-P2-002, Extraktion aus server.ts)
 * ====================================================================
 * Die Familie teilt sich die AceStep-/DiffRhythm-/Voice-Runtime-Helfer,
 * deshalb liegen /api/voice, /api/sound und /api/song in EINEM Modul:
 *   POST /api/voice/tts | /api/voice/sing | /api/voice/song
 *   POST /api/sound/generate | /api/song/generate
 *
 * Bewusst als Factory ohne Dependency-Objekt: alle 19 Helfer und alle Schemas
 * werden ausschliesslich hier gebraucht und sind mitgewandert (Nachweis:
 * scripts/route-dependency-graph.py --plan /api/voice,/api/sound,/api/song).
 * Geteilt ist nur `app` - das ist der Factory-Parameter.
 *
 * Der Code wurde 1:1 verschoben; die Einrueckung ist die einzige Aenderung.
 */
import {
  SoundGenerateSchema,
  VoiceSingSchema,
  SongGenerateSchema,
  VoiceSongSchema,
  VoiceTtsSchema,
} from '../../shared/schemas.ts';
import type { Response } from 'express';
import { normalizeForSpeech } from '../../src/core/audio/speechNormalization';
import type { Express } from 'express';
import { aiOrchestrator } from '../../src/core/ai/orchestrator/aiOrchestrator';
import type { AiTask } from '../../src/core/ai/orchestrator/types';
import { isSongLyrics } from '../../shared/songText';
import { cleanLyrics, sectionedLyrics, writeSongWords, type SongWords } from '../songLyrics';
import { MANIFEST_MODEL_IDS, YUE2_MAX_SECONDS, manifestTimeoutMs, yue2MaxSemanticTokens } from '../../src/core/ai/orchestrator/manifestLimits';
import { audioHostAllowlist, fetchOutboundBuffer, OutboundUrlError } from '../../src/core/ai/outboundUrl';
import { resolveRuntimeToken } from '../../src/core/ai/outboundSecrets';
import { isAiDisabled, isPseudoGpuFallback } from '../../src/core/ai/aiGate';
import { fleetMode } from '../../src/core/ai/orchestrator/podRouting';
import { AI_DISABLED, POD_UNAVAILABLE, UpstreamError, isPodUnavailable, isPodUnreachable, sendUpstreamFailure } from '../../src/core/ai/upstreamErrors';

// ===========================================================================
// VoiceMONK / soundMONK / songMONK: serverseitige Proxy-Endpunkte
// ---------------------------------------------------------------------------
// Der Browser ruft ausschließlich /api/voice/*, /api/sound/*, /api/song/* auf.
// RT-AUDIT-P1-014 (Betreiber-Vorgabe 2026-10-07, AI nur lokal): Es gibt KEINE
// Cloud-Fallbacks mehr (gehostete HF-Inference, HF-Inference-Endpoints und
// Replicate sind entfernt). Erzeugt wird ausschließlich über eigene Backends:
//   VOICE_AI_RUNTIME_URL   eigene audiomonastry-ai-runtime (Runpod-Pod/Hetzner)
//   SONG_AI_ACE_STEP_URL   eigener ACE-Step-Wrapper (optional)
//   SONG_AI_DIFF_RHYTHM_URL eigener DiffRhythm-Wrapper (optional)
// Ist nichts konfiguriert, antworten die Routen mit 503 und einem Hinweis.
//
// RT-AUDIT-P1-014-F2: Erster Weg ist die eigene FLOTTEN-ROLLE (nicht mehr die
// feste URL). endpointRegistry.ts gibt die Zuordnung vor:
//   voiceGen -> tts, audio.generate, stem.separate
//   music    -> sing, song
// Die Rolle ist der bessere Weg, weil sie mit der Session skaliert, Preload und
// Warmup kennt und im CostTracker mitgezaehlt wird. Die feste Runtime-URL bleibt
// der dokumentierte Rueckfall - beide Wege sind eigene Backends, kein Cloud-Pfad.
// ===========================================================================

/**
 * DA-2026-10-17-013: Modell-Override des Clients - jetzt WIRKLICH benutzt.
 *
 * Entscheidung: durchreichen (statt Validierung zu entfernen). Begruendung:
 * `VoiceMonkService` und `SongGenerator` senden `model` bereits, und ein Feld
 * zu pruefen und danach zu verwerfen ist die schlechtere Loesung - der Client
 * bekaeme stillschweigend ein anderes Modell als angefordert. Die Pruefung ist
 * eine feste Allowlist (kein Regex, kein freies Routing): nur Modelle, die auf
 * der Runtime bzw. im Rollen-Manifest tatsaechlich laufen. Zusaetzliche Modelle
 * per `VOICE_AI_MODEL_ALLOWLIST` (Komma).
 */
type VoiceModelTask = 'tts' | 'sing' | 'song';

const RUNTIME_MODEL_ENV: Record<VoiceModelTask, string> = {
  tts: 'VOICE_AI_RUNTIME_TTS_MODEL',
  sing: 'VOICE_AI_RUNTIME_SING_MODEL',
  song: 'VOICE_AI_RUNTIME_SONG_MODEL',
};

const RUNTIME_MODEL_DEFAULT: Record<VoiceModelTask, string> = {
  tts: 'qwen3-tts-17b',
  sing: 'acestep-v15-xl-turbo',
  song: 'yue2-3b',
};

;

/**
 * Serverseitige Allowlist je Task: nur Modell-IDs aus `model_manifest.json`.
 * Env-Defaults und `VOICE_AI_MODEL_ALLOWLIST` werden gegen `MANIFEST_MODEL_IDS`
 * gefiltert (fail closed, kein Legacy-Modell per Client-Override).
 */
export const RUNTIME_MODEL_ALLOWLIST: Record<VoiceModelTask, readonly string[]> = {
  tts: ['qwen3-tts-17b'],
  sing: ['acestep-v15-xl-turbo'],
  song: ['yue2-3b', 'acestep-v15-xl-turbo', 'acestep-v15-xl-base'],
};

function envTrim(name: string): string {
  return String(process.env[name] ?? '').trim();
}

/** Default-Modell eines Tasks (Env gewinnt gegen die Konstante). */
function runtimeModelDefault(task: VoiceModelTask): string {
  const fromEnv = envTrim(RUNTIME_MODEL_ENV[task]);
  return MANIFEST_MODEL_IDS.has(fromEnv) ? fromEnv : RUNTIME_MODEL_DEFAULT[task];
}

/** Alle fuer einen Task erlaubten Modelle (Allowlist + Env-Default + Zusatzliste). */
export function allowedVoiceModels(task: VoiceModelTask): string[] {
  const extra = envTrim('VOICE_AI_MODEL_ALLOWLIST')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => MANIFEST_MODEL_IDS.has(entry));
  return [...new Set([...RUNTIME_MODEL_ALLOWLIST[task], runtimeModelDefault(task), ...extra])];
}

/**
 * Loest den optionalen Client-Override auf. `null` heisst: Modell nicht erlaubt
 * (die Route antwortet 400). Ohne Override gilt das Env-/Konstanten-Modell.
 */
export function resolveVoiceRuntimeModel(
  task: VoiceModelTask,
  requested?: string,
): { model: string; override: boolean } | null {
  const wanted = String(requested ?? '').trim();
  if (!wanted) return { model: runtimeModelDefault(task), override: false };
  if (!allowedVoiceModels(task).includes(wanted)) return null;
  return { model: wanted, override: true };
}

/** Eigene Voice-Runtime aus der acht-Rollen-Vast-Flotte. */
function voiceRuntimeUrl(): string {
  return (process.env.VOICE_AI_RUNTIME_URL || '').trim();
}

const NO_RUNTIME_HINT = 'VOICE_AI_RUNTIME_URL auf die eigene audiomonastry-ai-runtime (Vast.ai/Hetzner) setzen';

// ---------------------------------------------------------------------------
// RT-AUDIT-P1-014-F2: Voice-Tasks zuerst ueber die Flotte, dann ueber die URL
// ---------------------------------------------------------------------------
// Das Modell der Rollen-Strecke steht hier, weil der Worker ausschliesslich IDs
// kennt, die im Manifest der Rolle liegen (roles.<rolle>.models). Die
// Runtime-Strecke behaelt ihre Env-Defaults (VOICE_AI_RUNTIME_*_MODEL).
export const ROLE_TASK_MODEL: Partial<Record<AiTask, string>> = {
  tts: 'qwen3-tts-17b',
  // Track-Generierung auf dem music-Pod (xl-turbo); xl-sft ist nicht im Manifest.
  song: 'acestep-v15-xl-turbo',
  // FLEET-P1-008 (2026-10-24): Handler steht - `generate_song` prueft
  // `is_moss_sfx_model` VOR dem Stable-Audio-Zweig und ruft `moss_soundeffect`
  // (handlers_voice.py, bf16 + torch.compile-Warmup vor /ready). Die Route zeigt
  // deshalb auf das Modell, das wirklich laeuft. Stable Audio bleibt als
  // Rueckfall im Code (generate_song), aber nicht als Rollen-Ziel.
  'audio.generate': 'moss-soundeffect-v2.0',
  // Gesang ueber ACE-Step xl-turbo (music); Bark ist nicht im Manifest.
  sing: 'acestep-v15-xl-turbo',
};

/**
 * Kann die Flotte diesen Task bedienen?
 *
 * Der lokale/deterministische Provider kann laut `canRun` auch `tts` und `song`
 * - er liefert aber TEXT, kein Audio. Er zaehlt hier deshalb nicht als
 * Rollen-Verfuegbarkeit, sonst wuerde ein unkonfigurierter Endpoint als
 * verfuegbar gelten und der Aufruf endete mit einem Nicht-Audio-Ergebnis.
 */
function roleTaskModel(task: AiTask): string | undefined {
  if (envTrim('AI_FLEET_MODE') === 'pods' && task === 'sing') return 'acestep-v15-xl-turbo';
  return task === 'song' && envTrim('AI_FLEET_MODE') === 'pods' ? 'yue2-3b' : ROLE_TASK_MODEL[task];
}

/** Pod-Betrieb, aber keine Rolle kann den Task bedienen (Pod fehlt oder KI ist aus). */
function podMissing(task: AiTask): boolean {
  return fleetMode() === 'pods' && !isPseudoGpuFallback() && !roleCanRun(task);
}

const podUnavailable = (task: AiTask) => (isAiDisabled()
  ? new UpstreamError(AI_DISABLED, `KI aus: ${task} nicht gestartet`)
  : new UpstreamError(POD_UNAVAILABLE, `kein Pod fuer ${task} erreichbar`));

function roleCanRun(task: AiTask): boolean {
  const model = roleTaskModel(task);
  if (!model) return false;
  return aiOrchestrator.providers.candidates(task, model).some((p) => p.id !== 'local');
}

/**
 * Audio-Buffer aus einer Worker-Antwort der Rolle.
 *
 * Der Pod liefert die Worker-Hülle `{status, task, model, result: {audioBase64, sampleRate}}`
 * (`pod_jobs.run_job`); das nackte Ergebnis bleibt ebenfalls gültig. Befund 2026-12-26: hier wurde
 * nur die oberste Ebene gelesen, deshalb endeten TTS, Gesang, Song und Sound mit echten Pods in 502.
 */
export function audioBufferFromWorkerResult(result: unknown, label: string): Buffer {
  const outer = (result ?? {}) as { result?: unknown; audioBase64?: unknown; audio?: unknown };
  const envelope = (outer.result && typeof outer.result === 'object' ? outer.result : outer) as { audioBase64?: unknown; audio?: unknown };
  const base64 =
    typeof envelope.audioBase64 === 'string'
      ? envelope.audioBase64
      : typeof envelope.audio === 'string'
        ? envelope.audio
        : '';
  if (!base64) throw new Error(`${label}: Worker-Antwort ohne audioBase64`);
  return Buffer.from(base64, 'base64');
}

/**
 * Audio ueber die Flotten-Rolle erzeugen.
 *
 * `null` heisst "diese Strecke kann den Task nicht" - dann greift die feste
 * Runtime-URL. Ein Fehler der Rolle bricht NICHT ab: die URL ist der
 * dokumentierte Rueckfall, der Grund wird aber laut geloggt (kein stiller
 * Wechsel). Ein `local`-Ergebnis zaehlt ebenfalls als nicht bedient.
 */
async function voiceRoleBuffer(task: AiTask, input: Record<string, unknown>, signal: AbortSignal, failure: { error?: unknown } = {}): Promise<Buffer | null> {
  const model = roleTaskModel(task);
  if (!model || !roleCanRun(task)) return null;
  try {
    const { provider, result } = await aiOrchestrator.providers.run(task, model, input, signal);
    if (provider === 'local') return null;
    return audioBufferFromWorkerResult(result, `Rolle ${task} (${model})`);
  } catch (err) {
    // Der Nutzer ist weg: nicht noch einmal auf dem nächsten Weg rechnen.
    if (signal.aborted) throw err;
    const detail = err instanceof Error ? err.message : 'Unbekannter Fehler';
    console.warn(`[voice] Rolle ${task} (${model}) fehlgeschlagen${voiceRuntimeUrl() ? ', Fallback auf die Runtime-URL' : ''}:`, detail);
    // Ohne Runtime-URL ist das die eigentliche Ursache; ein nicht erreichbarer Pod wird als solcher gemeldet.
    failure.error = isPodUnreachable(err) ? podUnavailable(task) : err;
    return null;
  }
}

/**
 * Voice-Task: erst die Rolle, dann die feste Runtime-URL.
 *
 * Zwei Eingaben, weil die Wege unterschiedliche Schluesselnamen lesen:
 * ACE-Step auf der Rolle nimmt `durationSeconds` (handlers_runpod.acestep_generate),
 * MusicGen auf der URL nimmt `maxDuration` (handlers.hf_generate).
 */
async function voiceTaskBuffer(
  task: AiTask,
  runtimeModel: string,
  runtimeInput: Record<string, unknown>,
  roleInput: Record<string, unknown>,
  signal: AbortSignal,
  timeoutMs = 180_000,
  /** DA-2026-10-17-013: bei einem Client-Override nur den Weg nehmen, der das Modell wirklich kennt. */
  allowRole = true,
): Promise<Buffer> {
  const failure: { error?: unknown } = {};
  const viaRole = allowRole ? await voiceRoleBuffer(task, roleInput, signal, failure) : null;
  if (viaRole) return viaRole;
  if (failure.error && !voiceRuntimeUrl()) throw failure.error;
  if (!voiceRuntimeUrl() && podMissing(task)) throw podUnavailable(task);
  // YuE2 is the explicitly selected song generator. Never masquerade a different fallback as YuE2.
  if (task === 'song' && runtimeModel === 'yue2-3b' && envTrim('AI_FLEET_MODE') === 'pods') {
    throw new UpstreamError('NO_AUDIO', 'YuE2-3B nicht bereit', 'YuE2 GPU handler/weights not ready; no silent MusicGen substitution');
  }
  return voiceRuntimeInference(task, runtimeModel, runtimeInput, signal, timeoutMs);
}

/**
 * Ruft den eigenen Custom-Container (audiomonastry-ai-runtime) über POST /infer auf.
 * Liefert das fertige WAV als Buffer zurück. Der Runtime-Handler muss
 * `{ audioBase64, sampleRate }` zurückgeben.
 */
async function voiceRuntimeInference(
  task: string,
  model: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
  timeoutMs = 180_000,
): Promise<Buffer> {
  const base = voiceRuntimeUrl();
  if (!base) throw new Error('VOICE_AI_RUNTIME_URL fehlt');
  // DA-2026-10-17-009: Der Runtime-Token gehoert zur Runtime. HF_TOKEN ist nur
  // noch ein dokumentierter Uebergang und geht AUSSCHLIESSLICH an Hosts der
  // Allowlist (Runtime-Hosts aus der Env bzw. `AI_SECRET_HOSTS`) - nie an eine
  // beliebige URL aus der Env.
  const token = resolveRuntimeToken(base, {
    runtimeToken: process.env.VOICE_AI_RUNTIME_TOKEN,
    hfToken: process.env.HF_TOKEN,
  });
  const resp = await fetch(`${base.replace(/\/+$/, '')}/infer`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ task, model, input }),
    // Nie vor der Handler-Frist aus dem Manifest aufgeben (YuE2 1200 s, SonicMaster 960 s).
    signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(timeoutMs, manifestTimeoutMs(model) ?? 0))]),
  });
  if (!resp.ok) {
    // DA-2026-10-17-014: Body nur ins Log, nicht in die Antwort.
    const detail = await resp.text().catch(() => '');
    throw new UpstreamError(
      'UPSTREAM_HTTP',
      `AI-Runtime ${model} HTTP ${resp.status}`,
      `${model} HTTP ${resp.status}: ${detail.slice(0, 300)}`,
      resp.status,
    );
  }
  const data = (await resp.json()) as { result?: { audioBase64?: string; sampleRate?: number } };
  if (!data.result?.audioBase64) {
    throw new UpstreamError('NO_AUDIO', `AI-Runtime ${model}: audioBase64 fehlt`, `${model}: Antwort ohne result.audioBase64`);
  }
  return Buffer.from(data.result.audioBase64, 'base64');
}
/** Bricht ab, sobald der Browser die Anfrage beendet – der Pod soll nicht für niemanden weiterrechnen. */
function clientAbortSignal(res: Response): AbortSignal {
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });
  return abort.signal;
}
function sendWavBuffer(res: Response, buf: Buffer): void {
  // YuE2 liefert FLAC; der Typ folgt dem Inhalt, sonst läge die Datei falsch benannt in der Bibliothek.
  res.setHeader('Content-Type', buf.subarray(0, 4).toString('latin1') === 'fLaC' ? 'audio/flac' : 'audio/wav');
  res.setHeader('Cache-Control', 'no-store');
  res.send(buf);
}
// ---------------------------------------------------------------------------
// ACE-Step 1.5 (MIT, Vocal-Songs) – optionaler externer SongMONK-Backend
// ---------------------------------------------------------------------------
function aceStepBaseUrl(): string {
  return (process.env.SONG_AI_ACE_STEP_URL || '').trim();
}
function aceStepHeaders(): Record<string, string> {
  const token = (process.env.SONG_AI_ACE_STEP_TOKEN || process.env.ACESTEP_API_KEY || '').trim();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}
/**
 * Pollt eine ACE-Step-kompatible `query_result`-Route bis Status 1 (ok) oder
 * 2 (failed) und laedt die fertige Audiodatei.
 *
 * ACE-Step und der DiffRhythm-Wrapper sprechen dasselbe Protokoll (release_task
 * → query_result → Audiodatei); der Ablauf liegt deshalb genau einmal hier.
 * Unterschiedlich sind nur die Kopfzeilen-Quelle und die Fehlerbezeichnung -
 * beides kommt als Parameter herein, damit die Meldungen wortgleich bleiben.
 */
/**
 * DA-2026-10-17-010 · Der Poll-Loop behandelt transiente Fehler als
 * "noch nicht fertig" (exportiert fuer tests/da010PollResilience.test.ts).
 */
export async function pollCompatibleTaskAudio(opts: {
  base: string;
  headers: Record<string, string>;
  taskId: string;
  deadline: number;
  timeoutMs: number;
  label: string;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const { base, headers, taskId, deadline, timeoutMs, label, signal } = opts;
  // DA-2026-10-17-010: Der query_result-Abruf liegt NICHT mehr ungeschuetzt im
  // Loop. Ein einzelner Timeout/ECONNRESET des Wrappers wirft sonst aus der
  // Funktion und der laufende GPU-Job verfaellt (Aufrufer sieht 502, obwohl bis
  // zur Deadline Zeit waere). Jetzt: Fehler als "noch nicht fertig" behandeln,
  // Fehlerzaehler erhoehen und erst nach MAX_CONSECUTIVE_POLL_ERRORS Fehlern
  // IN FOLGE abbrechen (Erfolg setzt den Zaehler zurueck).
  let consecutiveErrors = 0;
  const MAX_CONSECUTIVE_POLL_ERRORS = 5;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new UpstreamError('CANCELLED', `${label}: abgebrochen`);
    let queryResp: globalThis.Response;
    try {
      queryResp = await fetch(`${base}/query_result`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ task_id_list: [taskId] }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!queryResp.ok) {
        // 4xx/5xx des Wrappers: transient behandeln (der Wrapper kann beim
        // Startup/Reload kurz 500en), aber der Zaehler sieht es genauso.
        throw new Error(`HTTP ${queryResp.status}`);
      }
    } catch (error) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        throw new UpstreamError(
          'POLL_FAILED',
          `${label} Task ${taskId}: Abfrage laufend fehlerhaft (${consecutiveErrors}x in Folge)`,
          `${label}: ${error instanceof Error ? error.name : 'Fehler'} - Poll abgebrochen`,
        );
      }
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    // Reset erst nach einem VOLLSTAENDIG lesbaren Abruf - auch ein 200-Body
    // mit kaputtem JSON ist ein Fehler und darf den Zaehler nicht zurueck-
    // setzen (sonst erreicht der Zaehler bei JSON-Klemmern nie den Deckel).
    const queryData = await queryResp.json().catch(() => null) as {
      data?: Array<{ task_id?: string; status?: number; result?: string }>;
    } | null;
    if (queryData === null) {
      // Kaputtes JSON ist wie ein Netzfehler zu behandeln: transient, aber
      // gezaehlt - der Wrapper kann bei Uberlastung halbe Antworten liefern.
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        throw new UpstreamError(
          'POLL_FAILED',
          `${label} Task ${taskId}: Abfrage liefert kein gueltiges JSON (${consecutiveErrors}x in Folge)`,
          `${label}: query_result JSON unlesbar - Poll abgebrochen`,
        );
      }
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    consecutiveErrors = 0;
    const entry = (queryData.data ?? []).find((x) => x.task_id === taskId);
      if (entry?.status === 1 && entry.result) {
        // DA-2026-10-17-017: Die `result`-Spalte ist Freitext des Wrappers -
        // ohne Typ-Pruefung wuerde ein Objekt/eine Zahl als Liste gelesen.
        const parsed: unknown = JSON.parse(entry.result);
        const fileUrl = Array.isArray(parsed)
          ? (parsed[0] as { file?: unknown } | undefined)?.file
          : undefined;
        if (typeof fileUrl !== 'string' || !fileUrl) {
          throw new UpstreamError('NO_AUDIO_URL', `${label} Ergebnis ohne Audio-URL`, `${label}: result ohne file`);
        }
        // DA-2026-10-17-011: Die URL kommt vom Backend und wird deshalb
        // geprueft: nur http/https, keine privaten/loopback-Ziele, Host nur
        // aus der Allowlist, kein automatisches Folgen von Redirects.
        try {
          return await fetchOutboundBuffer(fileUrl, {
            baseUrl: base,
            allowedHosts: audioHostAllowlist(base),
            timeoutMs: 60_000,
          });
        } catch (error) {
          if (error instanceof OutboundUrlError) {
            throw new UpstreamError(
              'BLOCKED_AUDIO_URL',
              `${label}: Audio-URL abgelehnt (${error.code})`,
              `${label}: ${error.code} (${error.message})`,
            );
          }
          throw error;
        }
      }
    if (entry?.status === 2) throw new Error(`${label} Task ${taskId} fehlgeschlagen`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${label} Task ${taskId} Timeout nach ${timeoutMs} ms`);
}

/** ACE-Step REST (uv run acestep-api): async release_task → query_result → download. */
async function aceStepGenerateSong(input: {
  prompt: string;
  bpm?: number;
  durationSeconds: number;
  timeoutMs?: number;
  signal: AbortSignal;
}): Promise<Buffer> {
  const base = aceStepBaseUrl().replace(/\/+$/, '');
  if (!base) throw new Error('SONG_AI_ACE_STEP_URL fehlt');
  const timeoutMs = input.timeoutMs ?? 300_000;
  const deadline = Date.now() + timeoutMs;

  const releaseBody: Record<string, unknown> = {
    prompt: input.prompt.slice(0, 2000),
    thinking: true,
    audio_format: 'wav',
    // ACE-Step unterstützt 10–600 s; kürzere Wünsche werden auf 10 s angehoben.
    audio_duration: Math.max(10, Math.min(600, Math.round(input.durationSeconds || 30))),
  };
  if (input.bpm && Number.isFinite(input.bpm)) releaseBody.bpm = Math.max(30, Math.min(300, Math.round(input.bpm)));

  const releaseResp = await fetch(`${base}/release_task`, {
    method: 'POST',
    headers: aceStepHeaders(),
    body: JSON.stringify(releaseBody),
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]),
  });
  if (!releaseResp.ok) throw new Error(`ACE-Step release_task HTTP ${releaseResp.status}`);
  const releaseData = (await releaseResp.json()) as { data?: unknown; code?: number; error?: string | null };
  if (releaseData.code !== undefined && releaseData.code !== 200) {
    throw new Error(`ACE-Step release_task code ${releaseData.code}: ${releaseData.error ?? ''}`);
  }
  const data = releaseData.data as { task_id?: string; taskId?: string } | string | undefined;
  const taskId = typeof data === 'string' ? data : (data?.task_id ?? data?.taskId ?? '');
  if (!taskId) throw new Error('ACE-Step release_task ohne task_id');

  // Poll bis Status 1 (ok) oder 2 (failed).
  return pollCompatibleTaskAudio({
    base, headers: aceStepHeaders(), taskId, deadline, timeoutMs, label: 'ACE-Step', signal: input.signal,
  });
}
// ---------------------------------------------------------------------------
// DiffRhythm 2 (Apache-2.0) – optionaler zweiter SongMONK-Backend
// Offiziell gibt es noch keine REST-API; der Anschluss erfolgt über einen
// kleinen ACE-Step-kompatiblen Wrapper (release_task/query_result/audio).
// ---------------------------------------------------------------------------
function diffRhythmBaseUrl(): string {
  return (process.env.SONG_AI_DIFF_RHYTHM_URL || '').trim();
}
function diffRhythmHeaders(): Record<string, string> {
  const token = (process.env.SONG_AI_DIFF_RHYTHM_TOKEN || '').trim();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}
async function diffRhythmGenerateSong(input: {
  prompt: string;
  lyrics?: string;
  bpm?: number;
  durationSeconds: number;
  timeoutMs?: number;
  signal: AbortSignal;
}): Promise<Buffer> {
  const base = diffRhythmBaseUrl().replace(/\/+$/, '');
  if (!base) throw new Error('SONG_AI_DIFF_RHYTHM_URL fehlt');
  const timeoutMs = input.timeoutMs ?? 300_000;
  const deadline = Date.now() + timeoutMs;

  const releaseBody: Record<string, unknown> = {
    prompt: input.prompt.slice(0, 2000),
    lyrics: input.lyrics?.slice(0, 2000) ?? '',
    audio_format: 'wav',
    audio_duration: Math.max(10, Math.min(600, Math.round(input.durationSeconds || 30))),
  };
  if (input.bpm && Number.isFinite(input.bpm)) releaseBody.bpm = Math.max(30, Math.min(300, Math.round(input.bpm)));

  const releaseResp = await fetch(`${base}/release_task`, {
    method: 'POST',
    headers: diffRhythmHeaders(),
    body: JSON.stringify(releaseBody),
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]),
  });
  if (!releaseResp.ok) throw new Error(`DiffRhythm release_task HTTP ${releaseResp.status}`);
  const releaseData = (await releaseResp.json()) as { data?: unknown; code?: number; error?: string | null };
  const data = releaseData.data as { task_id?: string; taskId?: string } | string | undefined;
  const taskId = typeof data === 'string' ? data : (data?.task_id ?? data?.taskId ?? '');
  if (!taskId) throw new Error('DiffRhythm release_task ohne task_id');

  // Poll bis Status 1 (ok) oder 2 (failed) - derselbe Ablauf wie bei ACE-Step.
  return pollCompatibleTaskAudio({
    base, headers: diffRhythmHeaders(), taskId, deadline, timeoutMs, label: 'DiffRhythm', signal: input.signal,
  });
}
/** Sanitisiert Text/Prompts (kein Prompt-Injection-Rauschen, Länge begrenzt). */
function cleanVoiceText(raw: unknown, max = 500): string {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/**
 * MusicGen-Eingabe aus dem VoiceSong-Schema bauen: Dauer begrenzen, Stil/BPM
 * sanft bereinigen, Token-Budget ableiten. `/api/voice/song` und
 * `/api/song/generate` nutzen denselben Aufbau (gleiches Feld-Set, gleiches
 * Schema) - er liegt deshalb genau einmal hier.
 */
function buildMusicGenRequest(data: {
  prompt?: string;
  durationSeconds?: number;
  style?: string;
  bpm?: number;
}) {
  const clean = cleanVoiceText(data.prompt);
  const longest = roleTaskModel('song') === 'yue2-3b' ? YUE2_MAX_SECONDS : 30;
  const duration = Math.max(1, Math.min(longest, Number(data.durationSeconds) || 8));
  const maxTokens = Math.max(64, Math.round(duration * 50 / 8));
  // Prompt für MusicGen: Stil/BPM sauber anhängen (kein Freitext-Injection-Risiko).
  const styleClean = String(data.style ?? '').replace(/[^\p{L}\p{N}\s\-]/gu, '').trim().slice(0, 80);
  const bpmClean = Number.isFinite(Number(data.bpm)) && Number(data.bpm) > 0 ? Math.round(Number(data.bpm)) : 0;
  const inputs = [
    clean,
    styleClean ? `Style: ${styleClean}` : '',
    bpmClean ? `BPM: ${bpmClean}` : '',
  ].filter(Boolean).join(', ');
  return { clean, duration, parameters: { max_new_tokens: maxTokens }, styleClean, bpmClean, inputs };
}

/**
 * YuE2 (song-Rolle) liest `style` (Genre-/Stimm-Tags) und `lyrics` mit
 * Abschnittsmarken ([verse]/[chorus]/...); ohne `lyrics` lehnt der Handler
 * (handlers_fleet2026.yue2_song) jeden Auftrag ab. Der Prompt wird deshalb als
 * eigener [verse]-Abschnitt uebergeben, sofern er nicht schon Marken enthaelt.
 */
export function buildYue2RoleInput(data: { clean: string; styleClean: string; bpmClean: number; duration: number; words?: { style: string; lyrics: string } }) {
  const { words } = data;
  const tags = (words ? [words.style, data.bpmClean ? `${data.bpmClean} bpm` : ''].filter(Boolean).join(', ')
    : [data.styleClean, data.bpmClean ? `${data.bpmClean} bpm` : ''].filter(Boolean).join(' '));
  const lyrics = sectionedLyrics(words?.lyrics ?? data.clean);
  // Der Handler liest nur maxSemanticTokens (nicht durationSeconds): Dauer -> Tokenbudget
  // mit Tokenrate/Obergrenze aus model_manifest.json.
  return {
    style: tags || data.clean.slice(0, 200), lyrics, durationSeconds: data.duration,
    maxSemanticTokens: yue2MaxSemanticTokens(data.duration),
  };
}

const NO_LYRICS = { error: 'Die KI konnte gerade keinen Liedtext schreiben. Du kannst selbst einen Text eintragen.', code: 'NO_LYRICS' };

async function songWords(request: Parameters<typeof writeSongWords>[0], signal: AbortSignal): Promise<SongWords | undefined> {
  try {
    return (await writeSongWords(request, signal)) ?? undefined;
  } catch (error) {
    console.warn('[song] Liedtext nicht geschrieben:', (error as Error).message.slice(0, 200));
    return undefined;
  }
}

function songRoleInput(build: ReturnType<typeof buildMusicGenRequest>, words?: SongWords): Record<string, unknown> {
  if (roleTaskModel('song') === 'yue2-3b') return buildYue2RoleInput({ ...build, words });
  return { prompt: build.inputs, durationSeconds: build.duration };
}

// ===========================================================================
// soundMONK: Server-AI-Generierung (MusicGen/Runtime) – Browser-Fallback lokal
// ===========================================================================
const SOUND_DEFAULT_PROMPTS: Record<string, string> = {
  beat: 'electronic techno beat, 128 BPM, driving drums, acid bassline',
  bass: 'deep electronic bass one-shot, sub-heavy, punchy, short decay',
  atmosphere: 'dark ambient pad, wide reverb, evolving textures, cinematic',
  oneshot: 'electronic percussion one-shot, tight, clean transient, studio quality',
};

export function registerVoiceRoutes(app: Express): void {
  // --- POST /api/voice/tts  → Text → Stimme (Qwen3-TTS über die eigene Runtime) ---
  app.post('/api/voice/tts', async (req, res) => {
    const parsedTts = VoiceTtsSchema.safeParse(req.body ?? {});
    if (!parsedTts.success) {
      return res.status(400).json({ error: parsedTts.error.issues[0]?.message ?? 'invalid payload' });
    }
    const { text, model, language, speaker, instruct } = parsedTts.data;
    const clean = cleanVoiceText(text);
    if (!clean) return res.status(400).json({ error: 'text fehlt' });
    // VOICE-P1-001: Sprach-Normalisierung fuer die Flotte. Qwen3-TTS bekommt ausgeschriebene Zahlwoerter, aufgeloeste Abkuerzungen
    // und gesprochene Einheiten - sonst liest das Modell "17.09.2026", "19,99 €"
    // oder "z.B." als Zeichenkette vor. Der normalisierte Text steht als Header
    // in der Antwort, damit im Betrieb nachvollziehbar ist, WAS gesprochen wurde.
    const speech = normalizeForSpeech(clean);
    res.setHeader('X-Voice-Speech-Text', encodeURIComponent(speech.slice(0, 400)));
    // DA-2026-10-17-013: Override wird benutzt (Allowlist), nicht verworfen.
    // Die Pruefung steht VOR der Konfigurationspruefung: ein ungueltiges Modell
    // ist ein Client-Fehler (400), keine fehlende Runtime (503).
    const modelChoice = resolveVoiceRuntimeModel('tts', model);
    if (!modelChoice) return res.status(400).json({ error: 'Modell nicht erlaubt', code: 'MODEL_NOT_ALLOWED' });
    if (!voiceRuntimeUrl() && !roleCanRun('tts')) {
      if (podMissing('tts')) return sendUpstreamFailure(res, 'tts', podUnavailable('tts'));
      return res.status(503).json({ error: 'tts: keine Voice-Runtime konfiguriert', hint: NO_RUNTIME_HINT });
    }
    const runtimeModel = modelChoice.model;
    // Der Rollen-Worker kennt nur Modelle seines Manifests - bei einem fremden
    // Override deshalb direkt die Runtime nehmen (kein stiller Modelltausch).
    const allowRole = !modelChoice.override || allowedVoiceModels('tts').includes(modelChoice.model);
    // Der Worker-Vertrag ist hier identisch (text/language/speaker/instruct ->
    // {audioBase64, sampleRate}), deshalb EINE Eingabe fuer beide Wege.
    const ttsInput = {
      text: speech,
      language: cleanVoiceText(language, 50) || 'German',
      speaker: cleanVoiceText(speaker, 64) || 'Ryan',
      instruct: cleanVoiceText(instruct, 500),
    };
    try {
      const runtimeBuf = await voiceTaskBuffer('tts', runtimeModel, ttsInput, ttsInput, clientAbortSignal(res), 180_000, allowRole);
      return sendWavBuffer(res, runtimeBuf);
    } catch (err) {
      // DA-2026-10-17-014: generische Meldung + Correlation-ID, Detail im Log.
      return sendUpstreamFailure(res, 'tts', err);
    }
  });

  // --- POST /api/voice/sing  → Text → Gesang (Bark über die eigene Runtime) ---
  app.post('/api/voice/sing', async (req, res) => {
    const parsedSing = VoiceSingSchema.safeParse(req.body ?? {});
    if (!parsedSing.success) {
      return res.status(400).json({ error: parsedSing.error.issues[0]?.message ?? 'invalid payload' });
    }
    const { text, model } = parsedSing.data;
    const clean = cleanVoiceText(text);
    if (!clean) return res.status(400).json({ error: 'text fehlt' });
    // RT-AUDIT-P1-014-F2 + AI-RUNPOD-SING-001: `sing` laeuft ueber die Rolle
    // music (Manifest-Modell acestep-v15-xl-turbo, Task `sing` -> handlers.acestep_sing);
    // die feste Runtime-URL bleibt der Rueckfall. Vorher war der Rollen-Weg hier
    // unbedienbar, weil kein Modell task `sing` hatte.
    // DA-2026-10-17-013: Override gilt (Allowlist); fremdes Modell -> Runtime-Weg.
    // Zuerst pruefen: ungueltiges Modell = 400, nicht 503.
    const modelChoice = resolveVoiceRuntimeModel('sing', model);
    if (!modelChoice) return res.status(400).json({ error: 'Modell nicht erlaubt', code: 'MODEL_NOT_ALLOWED' });
    if (!voiceRuntimeUrl() && !roleCanRun('sing')) {
      if (podMissing('sing')) return sendUpstreamFailure(res, 'sing', podUnavailable('sing'));
      return res.status(503).json({ error: 'sing: keine Voice-Runtime konfiguriert', hint: NO_RUNTIME_HINT });
    }
    const runtimeModel = modelChoice.model;
    const allowRole = !modelChoice.override || modelChoice.model === ROLE_TASK_MODEL.sing;
    try {
      // VOICE-P1-001: auch der Singtext wird normalisiert (gleiche Aussprache-Regeln).
      // Bark singt am zuverlässigsten mit ♪-Noten-Prompt - auf beiden Wegen.
      const singText = `♪ ${normalizeForSpeech(clean)} ♪`;
      const runtimeBuf = await voiceTaskBuffer('sing', runtimeModel, { text: singText }, { text: singText }, clientAbortSignal(res), 180_000, allowRole);
      return sendWavBuffer(res, runtimeBuf);
    } catch (err) {
      // DA-2026-10-17-014
      return sendUpstreamFailure(res, 'sing', err);
    }
  });

  // --- POST /api/voice/song  → Prompt → Song (MusicGen über die eigene Runtime) ---
  app.post('/api/voice/song', async (req, res) => {
    const parsedSong = VoiceSongSchema.safeParse(req.body ?? {});
    if (!parsedSong.success) {
      return res.status(400).json({ error: parsedSong.error.issues[0]?.message ?? 'invalid payload' });
    }
    const { prompt, model, durationSeconds, style, bpm } = parsedSong.data;
    const songRequest = buildMusicGenRequest({ prompt, durationSeconds, style, bpm });
    const { clean, duration, inputs } = songRequest;
    if (!clean) return res.status(400).json({ error: 'prompt fehlt' });
    // DA-2026-10-17-013: Override gilt (Allowlist); fremdes Modell -> Runtime-Weg.
    // Zuerst pruefen: ungueltiges Modell = 400, nicht 503.
    const modelChoice = resolveVoiceRuntimeModel('song', model);
    if (!modelChoice) return res.status(400).json({ error: 'Modell nicht erlaubt', code: 'MODEL_NOT_ALLOWED' });
    if (!voiceRuntimeUrl() && !roleCanRun('song')) {
      if (podMissing('song')) return sendUpstreamFailure(res, 'song', podUnavailable('song'));
      return res.status(503).json({ error: 'song: keine Voice-Runtime konfiguriert', hint: NO_RUNTIME_HINT });
    }
    const runtimeModel = modelChoice.model;
    const allowRole = !modelChoice.override || modelChoice.model === roleTaskModel('song');
    try {
      const runtimeBuf = await voiceTaskBuffer(
        'song',
        runtimeModel,
        { prompt: inputs, maxDuration: duration },
        songRoleInput(songRequest),
        clientAbortSignal(res),
        240_000,
        allowRole,
      );
      return sendWavBuffer(res, runtimeBuf);
    } catch (err) {
      // DA-2026-10-17-014
      return sendUpstreamFailure(res, 'song', err);
    }
  });

  app.post('/api/sound/generate', async (req, res) => {
    const parsedSound = SoundGenerateSchema.safeParse(req.body ?? {});
    if (!parsedSound.success) {
      return res.status(400).json({ error: parsedSound.error.issues[0]?.message ?? 'invalid payload' });
    }
    const { kind, prompt, durationSeconds } = parsedSound.data;
    const kindClean = String(kind ?? 'beat').replace(/[^a-z]/gi, '').toLowerCase().slice(0, 20);
    const promptClean = cleanVoiceText(prompt, 300);
    const inputs = promptClean || SOUND_DEFAULT_PROMPTS[kindClean] || SOUND_DEFAULT_PROMPTS.beat;
    const duration = Math.max(2, Math.min(20, Number(durationSeconds) || 6));
    let lastError = '';
    const signal = clientAbortSignal(res);

    // soundMONK-Upgrade: ACE-Step 1.5 (MIT) kann Beats/Loops/Atmo/One-Shots erzeugen.
    if (aceStepBaseUrl()) {
      try {
        const aceBuf = await aceStepGenerateSong({
          prompt: inputs,
          durationSeconds: duration,
          timeoutMs: 300_000,
          signal,
        });
        return sendWavBuffer(res, aceBuf);
      } catch (aceErr) {
        if (signal.aborted) return;
        lastError = aceErr instanceof Error ? aceErr.message : 'Unbekannter Fehler';
        console.warn('[sound] ACE-Step fehlgeschlagen, Fallback auf Runtime:', lastError);
      }
    }

    if (!voiceRuntimeUrl() && !roleCanRun('audio.generate')) {
      if (podMissing('audio.generate')) return sendUpstreamFailure(res, 'soundMONK', podUnavailable('audio.generate'));
      return res.status(503).json({ error: 'soundMONK: keine AI-Runtime konfiguriert', hint: 'VOICE_AI_RUNTIME_URL (eigene Runtime) oder SONG_AI_ACE_STEP_URL setzen' });
    }
    const failure: { error?: unknown } = {};
    try {
      // RT-AUDIT-P1-014-F2: erst die Rolle voiceGen (Task audio.generate ->
      // Manifest-Modell moss-soundeffect-v2.0, der SFX-Handler des Workers).
      const roleBuf = await voiceRoleBuffer('audio.generate', { prompt: inputs, maxDuration: duration }, signal, failure);
      if (roleBuf) return sendWavBuffer(res, roleBuf);
    } catch (roleErr) {
      if (signal.aborted) return;
      console.warn('[sound] Rolle audio.generate fehlgeschlagen, Fallback auf Runtime:', roleErr instanceof Error ? roleErr.message : roleErr);
    }
    if (failure.error && !voiceRuntimeUrl()) return sendUpstreamFailure(res, 'sound generation', failure.error);
    try {
      const envSoundModel = (process.env.SOUND_AI_RUNTIME_MODEL || '').trim();
      // Nur Manifest-Modelle sind routbar; Default ist der SFX-Generator der voice-Rolle.
      const runtimeModel = MANIFEST_MODEL_IDS.has(envSoundModel) ? envSoundModel : 'moss-soundeffect-v2.0';
      const runtimeBuf = await voiceRuntimeInference(runtimeModel === 'moss-soundeffect-v2.0' ? 'audio.generate' : 'song', runtimeModel, { prompt: inputs, maxDuration: duration }, signal, 240_000);
      return sendWavBuffer(res, runtimeBuf);
    } catch (err) {
      // DA-2026-10-17-014: kein `detail` mehr an den Client; Grund im Log.
      console.warn('[sound] AI-Generierung fehlgeschlagen:', err instanceof Error ? err.message : err);
      return sendUpstreamFailure(res, 'sound generation', !voiceRuntimeUrl() && podMissing('audio.generate') ? podUnavailable('audio.generate') : err);
    }
  });

  // ===========================================================================
  // songMONK: eigener Song-Endpoint (aus VoiceMONK entkoppelt)
  // Backend-Reihenfolge: ACE-Step 1.5 (optional, Vocal-Songs) → DiffRhythm
  // (optional) → eigene Runtime (MusicGen). Kein Cloud-Fallback.
  // ===========================================================================
  // Liedtext vorab schreiben, damit man ihn vor dem Rendern lesen und ändern kann.
  app.post('/api/song/lyrics', async (req, res) => {
    const parsed = SongGenerateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'invalid payload' });
    const { clean, duration, styleClean, bpmClean } = buildMusicGenRequest(parsed.data);
    if (!clean) return res.status(400).json({ error: 'prompt fehlt' });
    const signal = clientAbortSignal(res);
    const words = await songWords({ description: clean, instructions: cleanLyrics(parsed.data.text), style: styleClean, bpm: bpmClean, seconds: duration }, signal);
    if (signal.aborted) return;
    return words ? res.json({ lyrics: words.lyrics }) : res.status(503).json(NO_LYRICS);
  });

  app.post('/api/song/generate', async (req, res) => {
    // Wie /api/voice/song, dazu ein zweites Feld: hier ist `prompt` die Beschreibung, dort der gesungene Text; `text` ist das zweite Feld.
    const parsedSongGen = SongGenerateSchema.safeParse(req.body ?? {});
    if (!parsedSongGen.success) {
      return res.status(400).json({ error: parsedSongGen.error.issues[0]?.message ?? 'invalid payload' });
    }
    const { prompt, model, durationSeconds, style, bpm } = parsedSongGen.data;
    const songRequest = buildMusicGenRequest({ prompt, durationSeconds, style, bpm });
    const { clean, duration, styleClean, bpmClean, inputs } = songRequest;
    if (!clean) return res.status(400).json({ error: 'prompt fehlt' });

    const acePrompt = [clean, styleClean].filter(Boolean).join(', ');

    // DA-2026-10-17-013: Der Client-Override wird benutzt. ACE-Step/DiffRhythm
    // sind Wrapper mit festem Modell - wer ein Modell vorgibt, laeuft deshalb
    // direkt ueber Rolle/Runtime, statt still ein anderes Modell zu bekommen.
    const modelChoice = resolveVoiceRuntimeModel('song', model);
    if (!modelChoice) return res.status(400).json({ error: 'Modell nicht erlaubt', code: 'MODEL_NOT_ALLOWED' });
    const preferRuntime = modelChoice.override || (envTrim('AI_FLEET_MODE') === 'pods' && modelChoice.model === 'yue2-3b');
    let lastError = '';
    const signal = clientAbortSignal(res);

    // YuE2 singt wörtlich: eigener Text, ein Prompt mit Abschnittsmarken oder ein vom Sprachmodell geschriebener Text.
    let words: SongWords | undefined;
    if (roleTaskModel('song') === 'yue2-3b' && roleCanRun('song')) {
      const text = cleanLyrics(parsedSongGen.data.text);
      if (isSongLyrics(text)) words = { style: [styleClean, clean].filter(Boolean).join(', '), lyrics: text };
      else if (!/^\s*\[[a-z -]+\]/i.test(clean)) {
        words = await songWords({ description: clean, instructions: text, style: styleClean, bpm: bpmClean, seconds: duration }, signal);
        if (signal.aborted) return;
        if (!words) return res.status(503).json(NO_LYRICS);
        // Der Text erscheint nach dem Rendern im Textfeld (Header, weil der Rumpf das Audio ist).
        res.setHeader('X-Song-Lyrics', encodeURIComponent(words.lyrics));
      }
    }

    // ACE-Step 1.5 (MIT, komplette Vocal-Songs) – optional per Env aktivierbar.
    if (!preferRuntime && aceStepBaseUrl()) {
      try {
        const aceBuf = await aceStepGenerateSong({
          prompt: acePrompt,
          bpm: bpmClean || undefined,
          durationSeconds: duration,
          timeoutMs: 300_000,
          signal,
        });
        return sendWavBuffer(res, aceBuf);
      } catch (aceErr) {
        if (signal.aborted) return;
        lastError = aceErr instanceof Error ? aceErr.message : 'Unbekannter Fehler';
        console.warn('[song] ACE-Step fehlgeschlagen, Fallback auf DiffRhythm/Runtime:', lastError);
      }
    }

    // DiffRhythm 2 (Apache-2.0) – optionaler zweiter Vocal-Song-Backend.
    if (!preferRuntime && diffRhythmBaseUrl()) {
      try {
        const diffBuf = await diffRhythmGenerateSong({
          prompt: acePrompt,
          lyrics: clean,
          bpm: bpmClean || undefined,
          durationSeconds: duration,
          timeoutMs: 300_000,
          signal,
        });
        return sendWavBuffer(res, diffBuf);
      } catch (diffErr) {
        if (signal.aborted) return;
        lastError = diffErr instanceof Error ? diffErr.message : 'Unbekannter Fehler';
        console.warn('[song] DiffRhythm fehlgeschlagen, Fallback auf Runtime:', lastError);
      }
    }

    // Eigene Backends zuletzt: erst die Rolle music (ACE-Step), dann die feste
    // Runtime (MusicGen small als Default, Medium spaeter per Env).
    if (voiceRuntimeUrl() || roleCanRun('song')) {
      const runtimeModel = modelChoice.model;
      const allowRole = !modelChoice.override || modelChoice.model === roleTaskModel('song');
      try {
        const runtimeBuf = await voiceTaskBuffer(
          'song',
          runtimeModel,
          { prompt: inputs, maxDuration: duration },
          songRoleInput(songRequest, words),
          signal,
          240_000,
          allowRole,
        );
        return sendWavBuffer(res, runtimeBuf);
      } catch (runtimeErr) {
        if (signal.aborted) return;
        lastError = runtimeErr instanceof Error ? runtimeErr.message : 'Unbekannter Fehler';
        if (isPodUnavailable(runtimeErr)) return sendUpstreamFailure(res, 'songMONK', runtimeErr);
        console.warn(`[song] Runtime-Song (${runtimeModel}) fehlgeschlagen:`, lastError);
      }
    }

    if (!aceStepBaseUrl() && !diffRhythmBaseUrl() && !voiceRuntimeUrl() && !roleCanRun('song')) {
      if (podMissing('song')) return sendUpstreamFailure(res, 'songMONK', podUnavailable('song'));
      return res.status(503).json({ error: 'songMONK: kein Song-Backend konfiguriert', hint: `${NO_RUNTIME_HINT} oder SONG_AI_ACE_STEP_URL/SONG_AI_DIFF_RHYTHM_URL` });
    }
    // DA-2026-10-17-014: `lastError` bleibt im Log (oben), nicht in der Antwort.
    return sendUpstreamFailure(res, 'songMONK', new UpstreamError('SONG_FAILED', lastError || 'kein Modell'));
  });

}
