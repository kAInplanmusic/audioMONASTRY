/**
 * audioMONASTRY · V3 Renderer im Pod (Betreiber 2026-12-16)
 * ==========================================================
 * Der Visuals-Renderer läuft auf dem GPU-Pod der Rolle `vis`
 * (`services/audiomonastry-ai-runtime/vast_app.py`, Endpunkte `/visual/*`).
 * Diese Brücke ist der EINZIGE Weg der App zum Pod:
 *
 *   App (Visuals-Schalter, Features 30 Hz) --/api/visual/pod/*--> Brücke --Bearer--> Pod /visual/*
 *   Pod /visual/stream (H.264/MPEG-TS) --> Transcoder (ffmpeg, MJPEG) --> VisualFrameHub --> /visual-out
 *
 * Regeln:
 * - Der Pod-Token (`AI_POD_TOKEN`) bleibt serverseitig; der Browser spricht nur mit `/api/visual/pod/*`.
 * - Die App spricht nie mit Vast, nur mit der Pod-URL, die ihr gegeben wird (`VAST_POD_URL_VIS`).
 * - TODO 3.4: Ein nicht verdrahteter oder nicht bereiter Pod blockiert weder den gemeinsamen Start noch Audio.
 *   Jeder Aufruf hat ein kurzes Zeitlimit; Fehler liefern `{ ok:false, reason }`, der Browser-Renderer bleibt
 *   dann der Fallback.
 * - Features werden nie gestaut: läuft noch ein Feature-POST, wird das neue Set verworfen (Live-Wert zählt).
 */
import { spawn } from 'node:child_process';
import type { VisualFrameHub } from './visualStream.ts';

export const VIS_FEATURE_KEYS = ['bass', 'mid', 'treble', 'rms', 'onset', 'energy', 'melodyStrength', 'melodyOnset'] as const;
const VIS_PHASE_KEYS = ['beatPhase', 'barPhase'] as const;
export const VIS_CONTROL_KINDS = ['effects', 'look', 'phase', 'track'] as const;
export type VisControlKind = (typeof VIS_CONTROL_KINDS)[number];

const DEFAULT_TIMEOUT_MS = 4_000;
/** Start mit Clips: der Pod lädt sie erst herunter. Bis dahin beliefert der Browser `/visual-out` weiter. */
const SCENE_START_TIMEOUT_MS = 60_000;
/** Obergrenze des Feature-Takts (Auftrag: 30–60 Hz). */
const MAX_FEATURE_HZ = 60;
/** Gleichzeitig laufende Feature-POSTs: hält 30 Hz auch bei ~250 ms Umlaufzeit (Miete 2026-12-26: mit einem nur 6 Hz). */
const MAX_FEATURES_IN_FLIGHT = 8;

export type VisPodState = 'unconfigured' | 'idle' | 'starting' | 'running' | 'failed';

export interface VisTranscoder {
  /** MPEG-TS-Bytes vom Pod. */
  write(chunk: Uint8Array): void;
  /** Beendet den Prozess (idempotent). */
  stop(): void;
}

export interface VisPodBridgeDeps {
  /** Basis-URL des vis-Pods ('' = nicht verdrahtet). */
  baseUrl: () => string;
  /** Gemeinsames Geheimnis App ↔ Pod ('' = fehlt). */
  token: () => string;
  hub: VisualFrameHub;
  fetchImpl?: typeof fetch;
  /** Startet MPEG-TS → JPEG (Vorgabe: ffmpeg). Jeder fertige JPEG-Frame geht an `onFrame`. */
  createTranscoder?: (onFrame: (jpeg: Buffer) => void, onExit: () => void) => VisTranscoder;
  timeoutMs?: number;
  sceneStartTimeoutMs?: number;
  now?: () => number;
  /** Echte Nutzung des vis-Pods (Sitzung, Steuerung, Bilder): sonst gilt die Rolle trotz laufender Visuals als untätig. */
  onActivity?: () => void;
}

export type VisPodResult = { ok: true; [key: string]: unknown } | { ok: false; reason: string; status?: number };

/** Nur bekannte Feature-Schlüssel, Werte auf 0..1 (bpm 0..300, Phasen 0..<1). */
export function sanitizeVisFeatures(raw: unknown): Record<string, number | number[]> | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const key of VIS_FEATURE_KEYS) {
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.min(1, Math.max(0, value));
  }
  const bpm = input.bpm;
  if (typeof bpm === 'number' && Number.isFinite(bpm)) out.bpm = Math.min(300, Math.max(0, bpm));
  // V7 Melodie: Tonklasse 0..<1, Verlauf -1..1, Chroma 12 × 0..1.
  if (typeof input.melodyPitch === 'number' && Number.isFinite(input.melodyPitch)) out.melodyPitch = input.melodyPitch - Math.floor(input.melodyPitch);
  if (typeof input.melodyContour === 'number' && Number.isFinite(input.melodyContour)) out.melodyContour = Math.min(1, Math.max(-1, input.melodyContour));
  const chroma = input.chroma;
  const chromaOut = Array.isArray(chroma) && chroma.length === 12 && chroma.every((v) => typeof v === 'number' && Number.isFinite(v))
    ? (chroma as number[]).map((v) => Math.min(1, Math.max(0, v))) : null;
  for (const key of VIS_PHASE_KEYS) {
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value - Math.floor(value);
  }
  if (Object.keys(out).length === 0) return null;
  return chromaOut ? { ...out, chroma: chromaOut } : out;
}

/**
 * Zerlegt einen MJPEG-Bytestrom (ffmpeg `image2pipe`) in einzelne JPEGs (SOI FFD8 … EOI FFD9).
 * Hält höchstens einen unvollständigen Frame im Puffer.
 */
export class JpegSplitter {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly onFrame: (jpeg: Buffer) => void, private readonly maxBytes = 2 * 1024 * 1024) {}

  push(chunk: Uint8Array): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    for (;;) {
      const start = this.buffer.indexOf(SOI);
      if (start < 0) {
        this.buffer = Buffer.alloc(0);
        return;
      }
      const end = this.buffer.indexOf(EOI, start + 2);
      if (end < 0) {
        this.buffer = start > 0 ? this.buffer.subarray(start) : this.buffer;
        if (this.buffer.length > this.maxBytes) this.buffer = Buffer.alloc(0);
        return;
      }
      this.onFrame(Buffer.from(this.buffer.subarray(start, end + 2)));
      this.buffer = this.buffer.subarray(end + 2);
    }
  }
}
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

/** Vorgabe-Transcoder: ffmpeg liest MPEG-TS von stdin und gibt MJPEG mit Hub-Takt aus. */
export function createFfmpegTranscoder(maxFps: number) {
  return (onFrame: (jpeg: Buffer) => void, onExit: () => void): VisTranscoder => {
    // Der Prozess entsteht nur, wenn ein Pod-Strom wirklich läuft.
    const child = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer', '-flags', 'low_delay',
      '-f', 'mpegts', '-i', 'pipe:0', '-an', '-r', String(maxFps), '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'] });
    const splitter = new JpegSplitter(onFrame);
    let stopped = false;
    child.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));
    child.on('exit', () => { stopped = true; onExit(); });
    child.on('error', () => { stopped = true; onExit(); });
    child.stdin.on('error', () => { /* Prozess weg: onExit meldet es */ });
    return {
      write: (chunk) => { if (!stopped) child.stdin.write(chunk); },
      stop: () => {
        if (stopped) return;
        stopped = true;
        try { child.stdin.end(); } catch { /* schon zu */ }
        child.kill('SIGTERM');
      },
    };
  };
}

export class VisPodBridge {
  private state: VisPodState = 'idle';
  private lastError = '';
  /** Zählt Start/Stop: die Antwort eines überholten Starts darf nichts mehr ändern. */
  private generation = 0;
  private scenes: { loaded: number; skipped: number } | null = null;
  private streamAbort: AbortController | null = null;
  private transcoder: VisTranscoder | null = null;
  private featuresInFlight = 0;
  private lastFeatureAt = 0;
  private featuresSent = 0;
  private featuresDropped = 0;
  private framesFromPod = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: VisPodBridgeDeps) {
    this.fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    this.timeoutMs = Math.max(250, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.now = deps.now ?? (() => Date.now());
  }

  configured(): boolean {
    return Boolean(this.deps.baseUrl() && this.deps.token());
  }

  /** true, solange der Pod `/visual-out` beliefert (Browser-Frames werden dann abgewiesen). */
  isActive(): boolean {
    return this.state === 'running';
  }

  status(): Record<string, unknown> {
    return {
      configured: this.configured(),
      state: this.configured() ? this.state : 'unconfigured',
      error: this.lastError || undefined,
      featuresSent: this.featuresSent,
      featuresDropped: this.featuresDropped,
      framesFromPod: this.framesFromPod,
      scenes: this.scenes ?? undefined,
    };
  }

  private async call(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<VisPodResult> {
    const base = this.deps.baseUrl();
    const token = this.deps.token();
    if (!base || !token) return { ok: false, reason: 'VIS_POD_UNCONFIGURED' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      let payload: Record<string, unknown> = {};
      try { payload = (await res.json()) as Record<string, unknown>; } catch { /* leerer Body */ }
      if (!res.ok) return { ok: false, reason: 'VIS_POD_HTTP', status: res.status };
      return { ...payload, ok: true };
    } catch {
      return { ok: false, reason: controller.signal.aborted ? 'VIS_POD_TIMEOUT' : 'VIS_POD_UNREACHABLE' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Startet die Pod-Sitzung und übernimmt deren Strom nach `/visual-out`. Blockiert nie länger als das Zeitlimit. */
  async start(config: Record<string, unknown> = {}): Promise<VisPodResult> {
    if (!this.configured()) {
      this.state = 'idle';
      return { ok: false, reason: 'VIS_POD_UNCONFIGURED' };
    }
    this.stopStream();
    this.deps.onActivity?.();
    this.state = 'starting';
    this.scenes = null;
    const generation = ++this.generation;
    const withScenes = Array.isArray(config.scenes) && config.scenes.length > 0;
    let result = await this.call('POST', '/visual/session', config,
      withScenes ? this.deps.sceneStartTimeoutMs ?? SCENE_START_TIMEOUT_MS : this.timeoutMs);
    // Lehnt der Pod den Start mit Clips ab, soll wenigstens das generative Feld laufen.
    if (withScenes && generation === this.generation && !result.ok && result.reason === 'VIS_POD_HTTP') {
      result = await this.call('POST', '/visual/session', { ...config, scenes: [] });
    }
    if (generation !== this.generation) return { ok: false, reason: 'VIS_POD_SUPERSEDED' };
    if (!result.ok) {
      // Der Pod kann nach unserem Zeitlimit noch fertig werden; ungenutzt soll er nicht weiterrendern.
      if (result.reason === 'VIS_POD_TIMEOUT') void this.call('DELETE', '/visual/session');
      this.state = 'failed';
      this.lastError = result.reason;
      return result;
    }
    this.lastError = '';
    this.state = 'running';
    if (typeof result.loadedScenes === 'number') this.scenes = { loaded: result.loadedScenes, skipped: Number(result.skippedScenes) || 0 };
    const fps = typeof config.fps === 'number' ? config.fps : 30;
    this.deps.hub.setSourceFps(fps);
    void this.pumpStream();
    return result;
  }

  async stop(): Promise<VisPodResult> {
    this.generation += 1;
    this.stopStream();
    const wasConfigured = this.configured();
    this.state = 'idle';
    if (!wasConfigured) return { ok: true, running: false };
    return this.call('DELETE', '/visual/session');
  }

  async control(kind: string, body: unknown): Promise<VisPodResult> {
    if (!(VIS_CONTROL_KINDS as readonly string[]).includes(kind)) return { ok: false, reason: 'VIS_CONTROL_UNKNOWN' };
    if (!body || typeof body !== 'object') return { ok: false, reason: 'VIS_CONTROL_BODY' };
    if (this.state !== 'running') return { ok: false, reason: 'VIS_POD_NOT_RUNNING' };
    this.deps.onActivity?.();
    return this.call('POST', `/visual/${kind}`, body);
  }

  /**
   * Feature-Set an den Pod. Fire-and-forget: kein Stau (höchstens MAX_FEATURES_IN_FLIGHT offen, sonst verworfen),
   * höchstens 60 Hz. Rückgabe sagt nur, ob gesendet wurde.
   */
  pushFeatures(raw: unknown): 'sent' | 'dropped' | 'invalid' | 'inactive' {
    if (this.state !== 'running') return 'inactive';
    const features = sanitizeVisFeatures(raw);
    if (!features) return 'invalid';
    const at = this.now();
    if (this.featuresInFlight >= MAX_FEATURES_IN_FLIGHT || (this.lastFeatureAt > 0 && at - this.lastFeatureAt < 1000 / MAX_FEATURE_HZ)) {
      this.featuresDropped += 1;
      return 'dropped';
    }
    this.featuresInFlight += 1;
    this.lastFeatureAt = at;
    this.featuresSent += 1;
    void this.call('POST', '/visual/features', features, Math.min(this.timeoutMs, 1_000))
      .finally(() => { this.featuresInFlight -= 1; });
    return 'sent';
  }

  private stopStream(): void {
    if (this.streamAbort || this.transcoder) this.deps.hub.setSourceFps(null);
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.transcoder?.stop();
    this.transcoder = null;
  }

  private async pumpStream(): Promise<void> {
    const base = this.deps.baseUrl();
    const token = this.deps.token();
    const abort = new AbortController();
    this.streamAbort = abort;
    const create = this.deps.createTranscoder ?? createFfmpegTranscoder(this.deps.hub.status().maxFps);
    const transcoder = create(
      (jpeg) => {
        if (abort.signal.aborted) return;
        this.framesFromPod += 1;
        this.deps.onActivity?.();
        this.deps.hub.publish(jpeg, 'image/jpeg');
      },
      () => { if (!abort.signal.aborted) this.fail('VIS_TRANSCODER_EXIT'); },
    );
    this.transcoder = transcoder;
    try {
      const res = await this.fetchImpl(`${base}/visual/stream`, {
        headers: { authorization: `Bearer ${token}` },
        signal: abort.signal,
      });
      if (!res.ok || !res.body) throw new Error('VIS_STREAM_HTTP');
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) transcoder.write(value);
      }
      if (!abort.signal.aborted) this.fail('VIS_STREAM_ENDED');
    } catch {
      if (!abort.signal.aborted) this.fail('VIS_STREAM_FAILED');
    }
  }

  private fail(reason: string): void {
    this.lastError = reason;
    this.state = 'failed';
    this.stopStream();
  }
}
