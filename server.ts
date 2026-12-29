import { decodeBackendAudio, AudioDecodeError } from './server/backendAudioDecode';
import { deskTitleContributor, mainProcessorSnapshot } from './server/backendMainProcessorControl';
import { attachBackendMainTransport } from './server/backendMainTransport';
import { speakerOutputState } from './server/speakerOutput';
import { attachBackendMainAccess } from './server/backendMainAccess';
import { BACKEND_MAIN_RATES, type BackendMainRate } from './src/core/transport/backendMainProtocol';
import express from 'express';
import * as BusboyModule from 'busboy';
import http from 'http';
import path from 'path';
import {
  createHash,
} from 'crypto';
import compression from 'compression';
import dotenv from 'dotenv';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import {
  cloudHealth,
  uploadSampleToR2,
} from './server/cloud.ts';
import { resolveAiRateLimits } from './src/config/aiRateLimits';
// ARCH-P2-002: server.ts wird schrittweise zerlegt. Route-Gruppen liegen als
// Factories unter server/routes/ und werden an ihrer Originalposition
// registriert (Reihenfolge = Middleware-Reihenfolge, siehe app.use oben).
import { registerCloudRoutes } from './server/routes/cloudRoutes.ts';
import { registerSessionRoutes } from './server/routes/sessionRoutes.ts';
import { registerAiRoutes } from './server/routes/aiRoutes.ts';
import { startAiSimulation } from './server/aiSimulation.ts';
import { installMasterBodyParser, registerMasterRoutes } from './server/routes/masterRoutes.ts';
import { registerVoiceRoutes } from './server/routes/voiceRoutes.ts';
import { createMusicLibraryAdapter } from './server/musicLibraryAdapter.ts';
// Der Stem-Job-Zaehler wird im Stem-Modul gefuehrt (dort schreibt ihn die Route);
// Ops- und Admin-Routen lesen ihn ueber diesen Getter - eine Wertkopie wuerde einfrieren.
import { registerStemRoutes, getStemActiveJobs } from './server/routes/stemRoutes.ts';
import { registerAdminRoutes } from './server/routes/adminRoutes.ts';
import { registerUploadRoutes } from './server/routes/uploadRoutes.ts';
import { registerMediaProxyRoutes } from './server/routes/mediaProxyRoutes.ts';
import { registerOpsRoutes } from './server/routes/opsRoutes.ts';
import { registerAgentRoutes } from './server/routes/agentRoutes.ts';
import { ResumableAgentRunner } from './src/core/ai/agentRuns';
import { MoaAgent } from './src/core/ai/MoaAgent';
import { aiOrchestrator } from './src/core/ai/orchestrator/aiOrchestrator';
import { onPluginActivity, onStudioPresence } from './src/core/ai/orchestrator/fleetWake';
import { activePodIds, adoptRunningPods, markPodActivity, noteStudioPresence, podAutoStopActive, podAutoStopSweepMs, podStandbyExpected, reconcileIdlePods, setPodWakeKillSwitch } from './src/core/ai/orchestrator/podStartTriggers';
import { setFleetAutostopHooks } from './src/core/ai/orchestrator/fleetAutostop';
import { createTrackBeats } from './server/trackBeats.ts';
import { createVisDirector } from './server/visDirector.ts';
import { createVisLlm } from './src/core/visual/visAgentLlm';
import { isPseudoGpuFallback, isRoleAllowed, visualsEnabled } from './src/core/ai/aiGate';
import { brainModelDefaults, llmRouter } from './src/core/ai/LlmRouter';
import type { AiTask } from './src/core/ai/orchestrator/types';
import { isPodInRotation, setPodHealthHooks, startPodHealthMonitor } from './src/core/ai/orchestrator/podHealthMonitor';
import { forwardAlertTexts } from './server/alertForward';
import { registerMediaRoutes } from './server/routes/mediaRoutes.ts';
import { registerRecordExportRoutes } from './server/routes/recordExportRoutes.ts';
import { installApiBodyParsers } from './server/apiBodyLimits.ts';
import { mosHarness } from './src/core/ai/orchestrator/mosHarness';
import { aiPersistence } from './src/core/ai/orchestrator/aiPersistence';
import { promptStore } from './src/core/ai/orchestrator/promptStore';
import { AuthoritativeSession } from './src/core/session/authoritativeSession';
import { extractSubFromSessionToken, looksLikeStudioSession, signStudioSession, verifyStudioSession } from './src/core/session/studioSession';
import { resolveMainOutUserId } from './src/core/session/mainOutGuard';
import { LatencyHistogram } from './src/core/observability/latencyHistogram';
import { createSessionRuntime, DEFAULT_PLUGIN_LOCK_TTL_MS } from './server/sessionRuntime.ts';
import { createRealtimeHub, type RealtimeHub } from './server/realtime.ts';
import { initAiStartModeFromEnv } from './src/core/ai/orchestrator/aiStartMode';
import { resolveRateLimitIdentity, resolveTrustedCostIdentity, SESSION_IDENTITY_HEADER } from './server/rateLimitKeys.ts';
import { buildCspPolicy, buildReportingHeaders, CSP_REPORT_PATH } from './server/csp.ts';
import { buildCrossOriginIsolationHeaders } from './server/crossOriginIsolation.ts';
// RC1-003: Laufzeit-Kill-Switch aus der Umgebung (KILL_SWITCH / MAINTENANCE_MODE).
import {
  isKillSwitchActive,
  killSwitchAllowedPaths,
  killSwitchPayload,
  killSwitchSource,
  shouldBlockRequest,
  KILL_SWITCH_RETRY_AFTER_SECONDS,
} from './server/killSwitch.ts';
// RC1-008: Ersatzstempel fuer /api/health ohne Docker-Build-Args.
import { primeBuildInfoFallback, readLocalGitCommit, readPackageVersion } from './server/buildInfo.ts';
// PROD-P1-006: Zugriffsschutz fuer die fremdrechtlichen Demo-Tracks unter /music.
import {
  decideMediaAccess,
  isMediaAccessDenied,
  isProtectedMediaPath,
  tokenFromCookieHeader,
  tokenFromQueryString,
} from './server/mediaAccess.ts';
import { registerAuthRoutes } from './server/routes/authRoutes.ts';
import { isPrivateMode, legalStartupWarning, registerLegalRoutes } from './server/legalPages.ts';
import { registerStudioLoginRoutes, STUDIO_LOGIN_DEFAULT_TTL_S } from './server/studioLogin.ts';
import { countsAsAppUse } from './server/idleSignal.ts';
import { registerSecurityRoutes, recordThrottledCspReport } from './server/routes/securityRoutes.ts';
import { UploadTooLargeError } from './server/chunkedUpload.ts';
import { noteVerifiedSession } from './server/requestIdentity.ts';
import { VisualFrameHub } from './server/visualStream.ts';
import { registerVisualRoutes } from './server/routes/visualRoutes.ts';
import { DEFAULT_VIS_POD_CONTROLS, VIS_POD_CONTROLS_STORE_KEY, registerVisPodRoutes, type VisPodControls } from './server/routes/visPodRoutes.ts';
import { VisPodBridge } from './server/visPodBridge.ts';
import { podBaseUrl, podToken } from './src/core/ai/orchestrator/podRouting';
import { catalogFromMcpTools, createMcpAgentExecutor } from './server/mcpAgentExecutor.ts';

// DCT-101: Stem-Queue-Backpressure – harte Grenze für parallele Demucs-Jobs.
const STEM_MAX_JOBS = Math.max(1, Number(process.env.STEM_MAX_JOBS ?? 2));

// RC1-008: Ersatzstempel fuer /api/health, wenn die Docker-Build-Args fehlen.
// Ohne das meldete ein frisch gebautes `dist/server.cjs` beim Rohstart
// `version:"dev", commit:"unknown"` (gemessen 2026-09-23) - der Rollback-Nachweis
// aus PROD-P0-003 war damit nur im gestempelten Container belastbar. Die
// Umgebung hat weiterhin Vorrang; fehlt auch sie, kommt `unknown`/`dev` zurueck
// und es wird KEINE Paritaet behauptet (siehe compareCommits).
primeBuildInfoFallback({
  version: readPackageVersion() ?? undefined,
  commit: readLocalGitCommit() ?? undefined,
});

/**
 * audioMONASTRY Server – VENDOR-/CLOUD-FREI.
 *
 * Diese Datei enthaelt KEINERLEI Verbindung zu externen Cloud-Anbietern.
 * Storage, Secret Manager oder GenAI. Der gesamte Stack (static
 * App + REST-API + WebRTC-Signaling) laeuft in einem Node-Prozess.
 *
 * Fuer Hetzner:  PORT=8080, NODE_ENV=production, `node dist/server.cjs`
 */

// ARCH-PERF-001: In Tests (VITEST=true / NODE_ENV=test) keine .env laden –
// sonst überschreibt dotenv die von den Tests kontrollierte Umgebung
// (z. B. STUDIO_ACCESS_TOKEN) und Server-Tests schlagen je nach Host-.env fehl.
if (process.env.VITEST !== 'true' && process.env.NODE_ENV !== 'test' && process.env.AUDIOMONASTRY_NO_AUTOSTART !== '1') {
  dotenv.config();
}

const app = express();
// Enable COOP and COEP for cross‑origin isolation required by Mediasoup SFU
app.use((req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  next();
});
const PORT = Number(process.env.PORT || 8080);

// DCT-108: In-Process-Metriken (keine neuen Dependencies, keine Secrets/Samples).
const metrics = {
  requests: 0,
  errors: 0,
  latencyMsSum: 0,
  // PROD-P1-004: Histogramm zusaetzlich zum Mittelwert - nur damit ist ein
  // Latenz-SLO (p95) berechenbar; ein Mittelwert verdeckt den langen Schwanz.
  latencyHistogram: new LatencyHistogram(),
  aiRequests: 0,
  aiFailures: 0,
  // AI-P2-006: Drop-Cache (Treffer sparen den bezahlten Modellaufruf).
  aiCacheHits: 0,
  aiCacheMisses: 0,
  stemRequests: 0,
  stemFailures: 0,
  telemetryEvents: 0,
  startedAt: Date.now(),
  lastRequestId: '',
  // P2 Live-Telemetrie-Dashboard: Client-Events nach type/source aufgeschlüsselt.
  // UI-2026-11-06-003: NULL-PROTOTYP. Ein Client-Label ist ein FREMDER Schlüssel;
  // auf einem Plain Object trifft `map["constructor"]` eine geerbte Funktion
  // (`[native code]1` als Zähler, im Prometheus-Export ungültiges Textformat) und
  // `map["__proto__"] = n` legt gar keinen Eintrag an (Event verschwindet).
  // Mit `Object.create(null)` gibt es keine geerbten Schlüssel — Lesen und
  // Schreiben treffen immer den eigenen Zähler.
  telemetryByType: Object.create(null) as Record<string, number>,
  telemetryBySource: Object.create(null) as Record<string, number>,
  // AM-E6-1: Xrun-/Dropout-Telemetrie (Histogramm-Quelle ist der Client;
  // der Server aggregiert für Prometheus/JSON-Metriken).
  telemetryXruns: 0,
  telemetryXrunsBySource: Object.create(null) as Record<string, number>,
  /**
   * F9-Fix: Zeitpunkt des letzten ERFOLGREICHEN App-Requests (< 400) auf einem
   * NICHT-Monitoring-Pfad. Das ist die dritte Saeule des Idle-Shutdown-Signals
   * neben den offenen Sockets und `/api/online`; Monitoring (health/metrics/
   * online/audit/idle-signal) darf die Instanz nicht selbst wachhalten.
   */
  lastAppActivityAt: 0,
};

// Aktive Socket.io-Verbindungen: der Messwert und der Sweep liegen in
// server/realtime.ts + server/socketLiveness.ts (F8) — hier steht nichts mehr.

// P4-2: Server-seitiges Audit-Log (Rollenwechsel, Lock-/State-Events, RBAC-Denials).
const serverAuditLog: { ts: string; userId: string; role: string; action: string; target?: string; ok: boolean }[] = [];
const MAX_SERVER_AUDIT = 1000;
function addServerAudit(userId: string, role: string, action: string, ok: boolean, target?: string): void {
  serverAuditLog.push({ ts: new Date().toISOString(), userId, role, action, target, ok });
  if (serverAuditLog.length > MAX_SERVER_AUDIT) serverAuditLog.splice(0, serverAuditLog.length - MAX_SERVER_AUDIT);
}

// ROLLENSYSTEM ENTFERNT (2026-09-14): Kein admin/producer/engineer/guest mehr.
// Es gibt nur noch: Session-Mitglieder (equal) + der mixerMONK-Lock-Owner (DJ).
const MAIN_OUT_USER_ID = (process.env.MAIN_OUT_USER_ID || '').trim();
function resolveSessionMainOutUserId(): string {
  const lockOwner = sessionRuntime.session.lockOwner('mixer');
  if (lockOwner) return lockOwner;
  return resolveMainOutUserId(MAIN_OUT_USER_ID, []);
}
// COLLAB-P0-001: Serverautoritativer Session-State (Revision/Sequenz/Snapshot +
// atomare Locks) ersetzt die frühere rohe `pluginLocks`-Map. Der Client bleibt
// optimistisch; der Server verwirft verspätete/doppelte Events deterministisch.
const PLUGIN_LOCK_TTL_MS = DEFAULT_PLUGIN_LOCK_TTL_MS; // 60 s + Heartbeat-Verlängerung (Fallback)
/** Socket.io-Referenz für Modul-Scope-Routen (E2E-Reset); null vor Start. */
let serverIo: any = null;
/** Echtzeit-Schicht (ARCH-P2-002); null vor dem Start. */
let realtimeHub: RealtimeHub | null = null;

// ARCH-P2-002: Der autoritative Session-Zustand, seine Persistenz, die Snapshots
// (Prüfsumme/Retention, PERSIST-P1-003) und der Lock-Sweep liegen in
// server/sessionRuntime.ts. Hier bleibt nur die EINE Instanz - die Handler und
// Routen greifen ueber `sessionRuntime` darauf zu, statt den Zustand im
// Modulscope zu teilen.
const sessionRuntime = createSessionRuntime({
  log: (message) => console.log(message),
  checksum: (input: string) => createHash('sha256').update(input).digest('hex'),
});
sessionRuntime.start();

// FLEET-P1-012 / Betreiber 2026-12-16: Leerlauf-Abgleich. Die App stoppt keine Pods
// und haelt keinen Vast-Schluessel; das tut allein scripts/vast-lifecycle-worker.py
// anhand von lastActivityAt/autoStop/podQueues aus /api/ai/fleet/status. Der Takt
// (`AI_POD_AUTOSTOP_SWEEP_MS`, Default 60 s) prueft nur, ob ein untaetiger Pod noch
// /ready antwortet, und setzt ihn sonst lokal auf off. Hintergrund, kein Audiopfad;
// `unref`, in Tests startet er gar nicht.
const fleetIdleSweep: ReturnType<typeof setInterval> | null =
  process.env.NODE_ENV === 'test' || process.env.VITEST || !podAutoStopActive()
    ? null
    : setInterval(() => { void reconcileIdlePods().catch(() => { /* geloggt in podStartTriggers */ }); }, podAutoStopSweepMs());
fleetIdleSweep?.unref?.();

// FLEET-P1-012: Nach einem Neustart laufen die Pods weiter, der Modulzustand ist aber weg.
// Deshalb jede konfigurierte Rolle einmal per /ready pruefen (kein Vast-Aufruf) und
// bereite uebernehmen.
if (process.env.NODE_ENV !== 'test' && !process.env.VITEST && podAutoStopActive()) {
  void adoptRunningPods()
    .then((pods) => {
      if (pods.length > 0) console.log(`[fleet] ${pods.length} laufende Pod(s) uebernommen: ${pods.join(', ')}`);
    })
    .catch(() => { /* geloggt in podStartTriggers */ });
}

// RT-AUDIT-P1-008: beim geordneten Herunterfahren (docker stop → SIGTERM) den
// entprellten Session-Save sofort schreiben – sonst gingen die letzten
// Änderungen verloren. Höchstens 3 s warten, dann beenden.
if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
  const flushAndExit = (signal: string) => {
    if (fleetIdleSweep) clearInterval(fleetIdleSweep);
    console.log(`[session] ${signal} – Session-Zustand wird gesichert …`);
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 3000).unref?.());
    void Promise.race([sessionRuntime.flush(), timeout]).finally(() => process.exit(0));
  };
  process.once('SIGTERM', () => flushAndExit('SIGTERM'));
  process.once('SIGINT', () => flushAndExit('SIGINT'));
}

// DCT-108: Request/Trace-ID-Middleware (Korrelation User-Action → HTTP → AI).
app.use((req, res, next) => {
  const id = (req.headers['x-request-id'] as string) || `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  res.setHeader('X-Request-Id', id);
  metrics.lastRequestId = id;
  const start = Date.now();
  metrics.requests += 1;
  res.on('finish', () => {
    const durationMs = Date.now() - start;
    metrics.latencyMsSum += durationMs;
    metrics.latencyHistogram.observe(durationMs);
    if (res.statusCode >= 400) metrics.errors += 1;
    // F9-Fix: letzte ECHTE App-Nutzung merken (Erfolg mit Studio-Zugang auf einem
    // Nicht-Monitoring-Pfad; Detail/Begruendung: server/idleSignal.ts).
    void countsAsAppUse(
      { method: req.method, url: req.originalUrl || req.url || '', statusCode: res.statusCode },
      () => studioAuthOpen || hasStudioAccess(req),
    ).then((used) => { if (used) metrics.lastAppActivityAt = Date.now(); })
      .catch((err) => console.error('[idle] Zugangspruefung fehlgeschlagen:', err));
  });
  next();
});

// DCT-105: Redis-/Multi-Instance-Readiness – bei gesetztem REDIS_URL wird der
// Socket.io-Redis-Adapter beim Serverstart aktiviert (siehe unten, io-Init).
// Ohne REDIS_URL läuft der In-Memory-Adapter (Single-Instance-Default).
if (process.env.REDIS_URL) {
  console.log('[signaling] REDIS_URL gesetzt – Socket.io-Redis-Adapter wird beim Start aktiviert.');
}

// AUDIT-2026-10-30-P1-005: Body-Parsing steht NICHT mehr hier, sondern NACH
// Auth + Rate-Limit (siehe unten, direkt vor den Routen). Vorher lag
// `express.json({ limit: '50mb' })` global VOR der Auth: ein anonymer Client
// konnte 50 MB JSON in den Parser schieben, bevor irgendetwas prüfte, wer er
// ist. Die Grenzen und ihre Reihenfolge stehen in `server/apiBodyLimits.ts`.
//
// Gzip/Brotli-Kompression für API + statische Assets (deutlich kleinere
// Payloads, gerade für JSON-Antworten und das SPA-Bundle).
app.use(compression());

// ===========================================================================
// Cross-Origin-Isolation (COOP/COEP) – aktiviert SharedArrayBuffer und
// WASM-/WebGPU-Multithreading (z. B. onnxruntime-web, Audio-Worklets).
// COEP 'credentialless' erlaubt weiterhin cross-origin Ressourcen ohne
// CORP-Header (Supabase-/R2-Audio-URLs), blockiert aber Credential-Zugriffe.
// ===========================================================================
app.use((_req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

// P-16: Security-Header (ohne CSP-Bruch – CSP separat, da Worklets/Blob/WebRTC
// besondere Regeln brauchen).
// F7-Fix: Die CSP wird jetzt aus der Umgebung ABGELEITET (server/csp.ts):
//   * kein pauschales `https:`/`wss:` mehr in `connect-src` (das erlaubte jedes
//     Ziel und machte die Policy unwirksam),
//   * `report-uri /api/security/csp-report` – vorher gab es KEIN Meldeziel, die
//     Report-Only-Policy meldete also ins Leere,
//   * `CSP_MODE=enforce` schaltet dieselbe Policy scharf (Default bleibt
//     `report-only`, siehe Begruendung in server/csp.ts).
const CSP_POLICY = buildCspPolicy(process.env as Record<string, string | undefined>);
// K2: COOP/COEP für crossOriginIsolated (SharedArrayBuffer-Audio-Ring).
// Je Browser: WebKit (iPhone/iPad/Safari) braucht eine andere COEP-Variante, sonst bleibt es dort stumm.
app.use((req, res, next) => {
  const CROSS_ORIGIN_ISOLATION = buildCrossOriginIsolationHeaders(process.env as Record<string, string | undefined>, req.get('user-agent') ?? '');
  res.vary('User-Agent');
  for (const [name, value] of Object.entries(CROSS_ORIGIN_ISOLATION)) res.setHeader(name, value);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
  res.setHeader(CSP_POLICY.headerName, CSP_POLICY.value);
  for (const [name, value] of Object.entries(buildReportingHeaders())) res.setHeader(name, value);
  next();
});

// SEC-P2-002: Secret zum Prüfen der kurzlebigen Portal-Session-Token.
// Fehlt es, werden Session-Token abgelehnt (fail-closed) — der Master-Token
// funktioniert unverändert weiter.
const STUDIO_SESSION_SECRET = (process.env.SESSION_SECRET || '').trim();

// P0-Security: In Produktion darf SESSION_SECRET nicht fehlen.
// Ohne SESSION_SECRET können keine kurzlebigen Session-Token ausgestellt werden
// (nur Master-Token ginge) — wir verlangen beides für volle Funktion.
const isProductionEnv = process.env.NODE_ENV === 'production';
if (isProductionEnv && STUDIO_SESSION_SECRET.length === 0) {
  console.error('[security] FATAL: SESSION_SECRET fehlt in Production. API ist bis auf /api/health geschlossen (fail-closed).');
  process.exit(1);
}

// --- Security: Rate limiting (per Env konfigurierbar fuer Lasttests) ---
const API_RATE_LIMIT_WINDOW_MS = Number(process.env.API_RATE_LIMIT_WINDOW_MS || 60 * 1000);
const API_RATE_LIMIT_MAX = Number(process.env.API_RATE_LIMIT_MAX || 60);
// AITodo Phase 18: explizite AI_RATE_*-Limits (Kostenbremse für KI-Routen).
const AI_RATE = resolveAiRateLimits(process.env as Record<string, string | undefined>);

// P-1: Studio-Zugangstoken. Wird vom Portal (Cloudflare Worker) gesetzt und
// als HttpOnly-Cookie `studio` an den Browser gegeben.
//   - Token gesetzt  → alle /api/* (außer health) + Socket.io-Handshake verlangen ihn.
//   - Token leer     → NUR mit explizitem Dev-/Test-Modus offen:
//       * NODE_ENV=production: immer geschlossen (fail-closed, 503)
//       * AUDIOMONASTRY_DEV_NO_AUTH=1 (nur außerhalb Production): lokaler Dev-Modus
//       * VITEST=true / NODE_ENV=test: Test-Modus
//     Ohne eine dieser Freigaben ist die API geschlossen (kein stiller Dev-Modus).
const STUDIO_ACCESS_TOKEN = (process.env.STUDIO_ACCESS_TOKEN || '').trim();
const studioTokenEnabled = STUDIO_ACCESS_TOKEN.length > 0;
// PROD-P0-001: Monitoring-Scrape. Ist SCRAPE_TOKEN gesetzt, sind die Lese-
// Metriken /api/metrics und /api/online fuer Prometheus mit x-scrape-token
// (oder Authorization: Bearer) erreichbar. Ohne SCRAPE_TOKEN bleibt alles
// unveraendert fail-closed ueber den Studio-Token.
const SCRAPE_TOKEN = (process.env.SCRAPE_TOKEN || '').trim();
const scrapeTokenEnabled = SCRAPE_TOKEN.length > 0;
// PROD-P1-004: Alertmanager ist ein Maschinen-Client und kann kein Studio-Cookie
// halten. Ohne diese Ausnahme starb JEDE Alarmzustellung mit 401
// (live belegt 2026-09-18: "unexpected status code 401 ... STUDIO_TOKEN_REQUIRED").
// Wie beim Scrape-Token gilt: nur diese eine Route, nur mit gueltigem Token,
// Konstantzeit-Vergleich - und ohne konfiguriertes Token bleibt alles fail-closed
// ueber die Studio-Auth.
const ALERT_WEBHOOK_TOKEN = (process.env.ALERT_WEBHOOK_TOKEN || '').trim();
const alertWebhookTokenEnabled = ALERT_WEBHOOK_TOKEN.length >= 16;
// P0-Security: Production läuft NIE ungeschützt. Fehlt der Studio-Token in
// Produktion, bleibt die API fail-closed (nur /api/health offen) statt fail-open.
// const isProductionEnv = process.env.NODE_ENV === 'production';  // MOVED UP - declared earlier with SESSION_SECRET check
/**
 * F8-Fix: Zweites Schloss des Session-Reset-Hooks. `NODE_ENV !== 'production'`
 * allein genuegte nicht — jeder Dev-/Test-Knoten mit Studio-Token hatte den Hook
 * offen. Ohne `AUDIOMONASTRY_TEST_RESET=1` ist die Route in JEDER Umgebung
 * abwesend (404), in Produktion unabhaengig davon (siehe server/routes/
 * sessionRoutes.ts und tests/sessionResetRoutes.test.ts).
 */
const testResetEnabled = !isProductionEnv && process.env.AUDIOMONASTRY_TEST_RESET === '1';
const devNoAuthExplicit = process.env.AUDIOMONASTRY_DEV_NO_AUTH === '1' && !isProductionEnv;
const testNoAuth = !isProductionEnv && (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test');
const studioAuthOpen = !studioTokenEnabled && (devNoAuthExplicit || testNoAuth);
const studioTokenMissing = !studioTokenEnabled && !studioAuthOpen;
if (studioTokenMissing) {
  console.error('[security] FATAL: STUDIO_ACCESS_TOKEN fehlt und kein expliziter Dev-/Test-Modus aktiv. API ist bis auf /api/health geschlossen (fail-closed).');
} else if (studioAuthOpen) {
  console.warn('[security] Unauthentifizierter Modus aktiv (AUDIOMONASTRY_DEV_NO_AUTH=1 bzw. Test).');
}

/** Konstantzeit-Vergleich zweier Token (Buffer-XOR). */
function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) diff |= bufA[i] ^ bufB[i];
  return diff === 0;
}

function studioTokenFromRequest(req: any): string {
  const header = String(req.headers?.['x-studio-token'] ?? '');
  if (header) return header;
  // Also check Authorization: Bearer <token>
  const authHeader = String(req.headers?.authorization ?? '');
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) return bearerMatch[1].trim();
  const cookie = String(req.headers?.cookie ?? '');
  const m = cookie.match(/(?:^|;\s*)studio=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

/** Gültiger Studio-Zugang (Master-Token oder signierte Session)? */
async function hasStudioAccess(req: any): Promise<boolean> {
  const token = studioTokenFromRequest(req);
  if (!token) return false;
  if (safeTokenEqual(token, STUDIO_ACCESS_TOKEN)) return true;
  return looksLikeStudioSession(token) && (await verifyStudioSession(token, STUDIO_SESSION_SECRET));
}

if (process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
}

// P0-Security: Produktions-Origin-Allowlist für die REST-API. Greift nur,
// wenn in Produktion explizit Origins konfiguriert sind (kein Breaking für
// lokale Dev-/Test-Umgebungen ohne Origin-Header).
const API_ALLOWED_ORIGINS = (
  process.env.API_ALLOWED_ORIGINS ||
  process.env.SIGNALING_ALLOWED_ORIGINS ||
  ''
)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use('/api', (req, res, next) => {
  // F7: Der CSP-Meldeendpunkt ist tokenfrei und wird vom Browser mit dem Origin
  // des DOKUMENTS aufgerufen - gemessen (2026-09-21): fremder Origin → HTTP 403
  // `ORIGIN_NOT_ALLOWED`, der Report war damit still und ungezaehlt verloren.
  // Ein Dokument-Origin ist keine API-Kennung: betroffen waeren u. a. die
  // www.-Variante, ein Vorschau-Host, eine alte IP oder der lokale Testlauf -
  // also genau die Faelle, aus denen Beobachtungsdaten kommen. Der Endpunkt
  // fuehrt keine Credentials, antwortet immer 204 und haelt nur Direktive+Hosts;
  // Missbrauch faengt sein eigenes 120/min-Budget. Deshalb hier ausgenommen
  // (wie schon bei der Auth).
  if (req.method === 'POST' && req.path === '/security/csp-report') return next();
  if (
    isProductionEnv &&
    API_ALLOWED_ORIGINS.length > 0 &&
    !API_ALLOWED_ORIGINS.includes('*')
  ) {
    const origin = String(req.headers?.origin ?? '');
    if (origin && !API_ALLOWED_ORIGINS.includes(origin)) {
      res.status(403).json({ error: 'origin-not-allowed', code: 'ORIGIN_NOT_ALLOWED' });
      return;
    }
  }
  next();
});

// P-1: Auth-Middleware für alle /api/* außer /api/health.
//
// SEC-2026-11-06-001: Auf `/api` gilt der Studio-Token NUR als Header
// (`x-studio-token`), als `Authorization: Bearer …` oder als `studio`-Cookie.
// Es gibt hier KEINE Query-Ausnahme mehr. Die frühere Ausnahme für
// `GET /api/visual/mjpeg?token=…` (VISUAL-P1-001, `<img>` kann keine Header
// setzen) war seit AUDIT-2026-10-30-P1-006 ein toter Durchlass: die MJPEG-Route
// weist Query-Tokens selbst ab, und der Beamer liest `/visual-stream/mjpeg`
// AUSSERHALB von `/api` per Einmal-Ticket (`POST /api/visual/mjpeg-ticket`).
// Sie öffnete die Routenlogik trotzdem für Unauthentifizierte (Ticket-Orakel).
// Der Nachweis steht in tests/securityAuthz.test.ts.
app.use('/api', async (req, res, next) => {
  if (req.path === '/health') return next();
  // VISION-Artefakte: das sind die vom Server selbst erzeugten Bilder/Clips/
  // Shows. Sie liegen bewusst token-frei wie /api/health — es ist dasselbe
  // öffentliche Material wie die R2-Public-URL (CFR2_PUBLIC_URL). Der Name
  // wird in der Route streng validiert (kein Pfadanteil, keine Liste).
  if (req.method === 'GET' && req.path.startsWith('/ai/vision/artifact/')) return next();
  // F7-Fix: CSP-Meldeweg. Der Browser sendet CSP-Reports OHNE eigene Header
  // (kein Cookie, kein Token moeglich) - mit Pflicht-Token waeren alle Meldungen
  // still verloren gegangen. Der Endpunkt ist rate-limitiert, nimmt nur wenige
  // hundert Bytes an, loggt nur Direktive + Host und antwortet immer 204.
  if (req.method === 'POST' && req.path === '/security/csp-report') return next();
  // PROD-P0-001: Scrape-Ausnahme nur fuer Lese-Metriken und nur mit gueltigem
  // Scrape-Token (konstantzeit-Vergleich). Ohne gueltiges Token laeuft die
  // Anfrage in die Studio-Auth weiter - nichts wird fail-open.
  // PROD-P1-004: Alarmzustellung (Alertmanager -> App -> Discord/Slack/Telegram).
  if (alertWebhookTokenEnabled && req.method === 'POST' && req.path === '/alerts/webhook') {
    const headerToken = String(req.headers?.['x-alert-token'] ?? '');
    const authHeader = String(req.headers?.authorization ?? '');
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const presented = headerToken || bearerToken;
    if (presented && safeTokenEqual(presented, ALERT_WEBHOOK_TOKEN)) return next();
  }
  if (
    scrapeTokenEnabled &&
    req.method === 'GET' &&
    (req.path === '/metrics' || req.path === '/online' || req.path === '/idle-signal')
  ) {
    // F9-Fix: `/idle-signal` kommt dazu — der Idle-Timer ist ein Maschinen-Client
    // (systemd, kein Cookie) und braucht das Signal genau dann, wenn niemand
    // angemeldet ist. Ohne diese Ausnahme waere die Antwort ein 401 und der Fix
    // haette denselben blinden Fleck wie das alte Skript.
    const headerToken = String(req.headers?.['x-scrape-token'] ?? '');
    const authHeader = String(req.headers?.authorization ?? '');
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const scrape = headerToken || bearerToken;
    if (scrape && safeTokenEqual(scrape, SCRAPE_TOKEN)) return next();
  }
  // P0-Security: fail-closed – ohne Studio-Token UND ohne expliziten
  // Dev-/Test-Modus ist die API geschlossen (kein stiller Dev-Modus).
  if (studioTokenMissing) {
    res.status(503).json({ error: 'server not configured', code: 'STUDIO_TOKEN_MISSING' });
    return;
  }
  if (studioAuthOpen) return next();
  const token = studioTokenFromRequest(req);
  if (token && safeTokenEqual(token, STUDIO_ACCESS_TOKEN)) return next();
  // SEC-P2-002: Das Portal gibt dem Browser jetzt ein kurzlebiges, signiertes
  // Session-Token (`v1.<exp>.<hmac>`) statt des Master-Tokens. Additiv: der
  // Master-Token oben bleibt gültig (Skripte/CI/API-Clients/alte Cookies).
  // Ohne SESSION_SECRET auf dem Server ist diese Prüfung fail-closed.
  if (token && looksLikeStudioSession(token) && (await verifyStudioSession(token, STUDIO_SESSION_SECRET))) {
    noteVerifiedSession(req, extractSubFromSessionToken(token));
    return next();
  }
  res.status(401).json({ error: 'unauthorized', code: 'STUDIO_TOKEN_REQUIRED' });
});

/**
 * F5-Fix: Der Limiter-Schluessel ist NICHT mehr der Studio-Token selbst.
 *
 * Live belegt (2026-09-20, externe Instanz): mit dem Master-Token als Schluessel
 * teilten sich alle vier Browser-Nutzer, das Portal, die Monitoring-Skripte und
 * die Flotten-Aufrufe EIN Budget von 60/min (75 sequenzielle Aufrufe -> exakt
 * 60x200 + 15x429, `Retry-After: 56`). Die Identitaet kommt jetzt aus der
 * Nutzer-/Session-Ebene (signiertes Portal-Session-Token bzw. gemeldetes
 * `x-session-id`), sonst aus der IP – Details und Begruendung in
 * server/rateLimitKeys.ts.
 */
const studioKeyGenerator = (req: any): string =>
  resolveRateLimitIdentity(
    {
      token: studioTokenFromRequest(req),
      sessionId: req.headers?.[SESSION_IDENTITY_HEADER] ?? req.headers?.[String(SESSION_IDENTITY_HEADER)],
      ip: req.ip,
    },
    ipKeyGenerator,
  );

/** AI/agent billing safeguards must never trust user-supplied session headers. */
const costKeyGenerator = (req: any): string =>
  resolveTrustedCostIdentity(
    { token: studioTokenFromRequest(req), ip: req.ip },
    ipKeyGenerator,
  );

/** Health ist ein Monitoring-/Liveness-Endpunkt – nie unter einem Nutzer-Budget. */
const isHealthRequest = (req: { originalUrl?: string; url?: string }): boolean => {
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  return path === '/api/health';
};

/**
 * Start-Vorladen des Studio-Speichers und der Server-Bibliothek: jede Seite
 * lädt beides einmal beim Start (nichts liegt mehr auf dem Gerät). Reine
 * Lesezugriffe – eigenes Budget, damit Neuladen nicht das Nutzer-Budget frisst.
 */
const isStartupReadRequest = (req: { method?: string; originalUrl?: string; url?: string }): boolean => {
  if (String(req.method || '').toUpperCase() !== 'GET') return false;
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  return path === '/api/store' || path === '/api/library/uploads';
};

/** Meldeweg der CSP (tokenfrei, siehe server/routes/securityRoutes.ts). */
const isCspReportRequest = (req: { method?: string; originalUrl?: string; url?: string }): boolean => {
  if (String(req.method || '').toUpperCase() !== 'POST') return false;
  return String(req.originalUrl || req.url || '').split('?')[0] === CSP_REPORT_PATH;
};

// FEAT-P3-003: Ein Chunk-Upload ist per Definition eine REQUEST-SERIE. Live
// belegt (2026-09-18): der allgemeine Limiter (60/min) und besonders der
// "expensiv"-Limiter (10/min) haben einen 5-MB-Upload nach 20 Chunks mit 429
// beendet - ein 100-MB-Upload haette nie durchlaufen koennen. Chunks sind
// ausserdem I/O (kein KI-/Cloud-Aufwand), die Kostenbremse gilt weiter fuer den
// Scan-/Ablage-Schritt. Deshalb: eigene Ausnahme vom allgemeinen Limit plus
// eigener Limiter mit eigenem Budget fuer die Chunk-Routen.
// Nur der Pfad zählt: mit `includes` auf der ganzen Adresse hob ein angehängtes
// `?x=/api/upload/chunk` jedes Limit auf.
const underPath = (req: { originalUrl?: string; url?: string }, prefix: string): boolean => {
  const path = String(req.originalUrl || req.url || '').split('?')[0].toLowerCase();
  return path === prefix || path.startsWith(`${prefix}/`);
};
const isChunkUploadRequest = (req: { originalUrl?: string; url?: string }): boolean => underPath(req, '/api/upload/chunk');

// AI-P1-006: Gleiche Ueberlegung fuer die Agent-Laeufe. Live belegt
// (2026-09-18): ein laufender Lauf wird vom Client regelmaessig abgefragt - das
// Status-LESEN landete hinter der Kostenbremse (10/min) und lief nach wenigen
// Polls in 429, obwohl es nichts kostet. Deshalb: eigener Limiter fuer die
// Agent-Routen; die teuren SCHREIB-Aufrufe (Lauf starten/fortsetzen) bleiben
// zusaetzlich unter der Kostenbremse.
const isAgentRequest = (req: { originalUrl?: string; url?: string }): boolean => underPath(req, '/api/ai/agent/runs');
/** Lesender Zugriff auf einen Lauf: kostet nichts, darf nicht gebremst werden. */
const isAgentReadRequest = (req: { originalUrl?: string; url?: string; method?: string }): boolean =>
  String(req.method || '').toUpperCase() === 'GET' && isAgentRequest(req);

const isFleetStatusRequest = (req: { originalUrl?: string; url?: string; method?: string }): boolean =>
  String(req.method || '').toUpperCase() === 'GET' && String(req.originalUrl || req.url || '').split('?')[0] === '/api/ai/fleet/status';

/** KI-Schalter, Auftragsabbruch und Flotten-Stopp: sie senken Kosten und müssen auch nach vielen Aufträgen durchkommen. */
const isAiStopRequest = (req: { originalUrl?: string; url?: string; method?: string }): boolean =>
  String(req.method || '').toUpperCase() === 'POST'
  && /^\/api\/ai\/(mode|fleet\/sleep|jobs\/[^/]+\/cancel)$/.test(String(req.originalUrl || req.url || '').split('?')[0]);

const AGENT_RATE_LIMIT_MAX = Number(process.env.AI_AGENT_RATE_LIMIT_MAX || 240);

const agentLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: AGENT_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many agent requests, please slow down.', code: 'AGENT_RATE_LIMIT' },
  keyGenerator: costKeyGenerator,
  skip: isAgentReadRequest,
});

const UPLOAD_CHUNK_RATE_LIMIT_MAX = Number(process.env.UPLOAD_CHUNK_RATE_LIMIT_MAX || 240);

// F5-Fix: /api/health lag bisher HINTER dem allgemeinen /api-Limiter und teilte
// sich damit das Nutzer-Budget. Live gemessen (2026-09-20): 30 parallele
// /api/health -> 300/300 HTTP 429, d. h. Monitoring und Alarmierung konnten
// durch normalen Studio-Betrieb mitgerissen werden (genau das Gegenteil dessen,
// was ein Health-Endpunkt leisten soll). Health hat jetzt einen EIGENEN,
// grosszuegigen Limiter pro IP (Default 600/min = 10/s) und ist aus dem
// allgemeinen Limiter ausgenommen. Die Bremse bleibt trotzdem: der Endpunkt ist
// tokenfrei und darf kein unbegrenzter Verstaerker sein.
const HEALTH_RATE_LIMIT_MAX = Number(process.env.HEALTH_RATE_LIMIT_MAX || 600);

const healthLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: HEALTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many health requests, please slow down.', code: 'HEALTH_RATE_LIMIT' },
  // Monitoring (Prometheus/Alertmanager/Portal) haelt keinen Studio-Token:
  // Health wird deshalb bewusst pro IP gezaehlt, nicht pro Nutzer.
  keyGenerator: (req: any) => ipKeyGenerator(req.ip),
});

// Meldeweg der CSP: ebenfalls tokenfrei und deshalb mit eigenem, engem Budget,
// damit ein fehlerhaftes Deployment das Log nicht fluten kann.
const CSP_REPORT_RATE_LIMIT_MAX = Number(process.env.CSP_REPORT_RATE_LIMIT_MAX || 120);

const cspReportLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: CSP_REPORT_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many reports, please slow down.', code: 'CSP_REPORT_RATE_LIMIT' },
  keyGenerator: (req: any) => ipKeyGenerator(req.ip),
});

// Start-Vorladen (Studio-Speicher, Server-Bibliothek): eigenes Budget pro
// Nutzer/Session, Default 600/min.
const STARTUP_READ_RATE_LIMIT_MAX = Number(process.env.STARTUP_READ_RATE_LIMIT_MAX || 600);

const startupReadLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: STARTUP_READ_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.', code: 'STARTUP_READ_RATE_LIMIT' },
  keyGenerator: studioKeyGenerator,
  skip: (req) => !isStartupReadRequest(req),
});

/**
 * Visual-Bank: reines Medien-LESEN (Clips/Bilder aus R2), kein KI-/Cloud-Aufwand.
 * Eine Show braucht rechnerisch ~10 Clips/min, jeder Prefetch mehr; die
 * Kostenbremse (10/min) haette die Show nach einer Minute schwarz gemacht.
 * Deshalb eigenes Budget — wie bei Health und den Upload-Chunks.
 */
const isVisualBankRequest = (req: { method?: string; originalUrl?: string; url?: string }): boolean => {
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  return path.startsWith('/api/ai/vision/bank/');
};

const VISUAL_BANK_RATE_LIMIT_MAX = Number(process.env.VISUAL_BANK_RATE_LIMIT_MAX || 600);

const visualBankLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: VISUAL_BANK_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many bank requests, please slow down.', code: 'VISUAL_BANK_RATE_LIMIT' },
  keyGenerator: studioKeyGenerator,
});

/**
 * Visual-Features (V3): die Oberflaeche sendet das Feature-Set des Main-Mix mit
 * 30-60 Hz an den Renderer-Pod. Unter dem allgemeinen Limit (60/min) war nach
 * zwei Sekunden Schluss, und der DJ bekam auf ALLE uebrigen API-Wege 429
 * (Befund 2026-12-26). Eigenes Budget: 60 Hz plus Reserve; die Bruecke
 * verwirft Ueberzaehliges ohnehin und staut nie.
 */
const isVisualFeatureRequest = (req: { method?: string; originalUrl?: string; url?: string }): boolean =>
  req.method === 'POST' && String(req.originalUrl || req.url || '').split('?')[0] === '/api/visual/pod/features';

const VISUAL_FEATURE_RATE_LIMIT_MAX = Number(process.env.VISUAL_FEATURE_RATE_LIMIT_MAX || 4200);

const visualFeatureLimiter = rateLimit({
  windowMs: 60 * 1000, // fester Takt: 60 Hz x 60 s = 3600
  max: VISUAL_FEATURE_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many visual features, please slow down.', code: 'VISUAL_FEATURE_RATE_LIMIT' },
  keyGenerator: studioKeyGenerator,
  skip: (req) => !isVisualFeatureRequest(req),
});

const apiLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS, // Standard: 1 Minute
  max: API_RATE_LIMIT_MAX, // Standard: 60 Requests/Minute je Session/IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
  keyGenerator: studioKeyGenerator,
  // Eigene Budgets bleiben eigene Budgets: Chunks, Agent-Laeufe, Health, der
  // CSP-Meldeweg und die Visual-Bank laufen NICHT unter dem allgemeinen Limit.
  skip: (req) =>
    isChunkUploadRequest(req) ||
    isAgentRequest(req) ||
    isHealthRequest(req) ||
    isCspReportRequest(req) ||
    isStartupReadRequest(req) ||
    isVisualFeatureRequest(req) ||
    isVisualBankRequest(req),
});

// Chunk-Stream: eigenes, groesseres Budget (Default 240/min = 4 Chunks/s bei
// 4-MB-Chunks ~ 1 GB/min). Der Client wiederholt 429 mit Backoff.
const uploadChunkLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: UPLOAD_CHUNK_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many upload chunks, please slow down.', code: 'UPLOAD_CHUNK_RATE_LIMIT' },
  keyGenerator: studioKeyGenerator,
});

// Teure KI-/Cloud-/Upload-Routen: enges Limit je Nutzer-/Session-Identitaet
// (Kostenbremse). Legacy-Env API_EXPENSIVE_RATE_LIMIT_MAX bleibt respektiert
// (Server-Tests/Lasttests).
const legacyExpensiveMax = Number(process.env.API_EXPENSIVE_RATE_LIMIT_MAX || 0);
const expensiveLimiter = rateLimit({
  windowMs: AI_RATE.expensiveWindowMs,
  max: legacyExpensiveMax > 0 ? legacyExpensiveMax : AI_RATE.expensiveMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Zu viele Aufträge in kurzer Zeit, bitte kurz warten.', code: 'EXPENSIVE_RATE_LIMIT' },
  keyGenerator: costKeyGenerator,
  // Statusabfragen eines Laufs kosten nichts (nur das Starten/Fortsetzen) —
  // und die Visual-Bank ist reines Medien-Lesen (eigenes Budget oben).
  // Die Rollen-Anzeige fragt den Flottenstand alle 10 s ab; das verbrauchte
  // sonst 6 der 10 Auftraege je Minute (bleibt unter dem allgemeinen Limit).
  skip: (req) => isAgentReadRequest(req) || isVisualBankRequest(req) || isFleetStatusRequest(req) || isAiStopRequest(req),
});

app.use('/api/health', healthLimiter);
// F7: Gedrosselte CSP-Reports ZAEHLEN - und zwar VOR dem Limiter, weil der
// Limiter die Anfrage selbst mit 429 beendet (ein danach registrierter Zaehler
// saehe sie nie). Ohne diese Zahl waere eine Report-Flut genau der Fall, den
// der Meldeweg nicht sichtbar macht.
app.use(CSP_REPORT_PATH, (_req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode === 429) recordThrottledCspReport();
  });
  next();
});
app.use(CSP_REPORT_PATH, cspReportLimiter);
app.use('/api', startupReadLimiter);
app.use('/api', visualFeatureLimiter);
app.use('/api', apiLimiter);
// `/api/upload/sample` (Scan + Ablage) bleibt unter der Kostenbremse; die
// Chunk-Routen nicht - sie laufen dafuer unter `uploadChunkLimiter`.
app.use(['/api/ai', '/api/voice', '/api/sound', '/api/song', '/api/separate-stems', '/api/cloud/upload', '/api/cloud/sync', '/api/upload/sample'], expensiveLimiter);
app.use('/api/upload/chunk', uploadChunkLimiter);
// Bank-Clips: eigenes, grosszuegiges Budget (Default 600/min); die Route ist
// reines Lesen aus R2 und darf weder Kostenbremse noch Nutzer-Budget teilen.
app.use('/api/ai/vision/bank', visualBankLimiter);

// Test middleware: set userId for authenticated requests in test environments
if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
  app.use('/api/ai/agent/runs', (req, _res, next) => {
    (req as import('express').Request).userId = 'test-user';
    next();
  });
}

app.use('/api/ai/agent/runs', agentLimiter);

// ---------------------------------------------------------------------------
// RC1-003: Kill-Switch. Wird aus der UMGEBUNG gelesen (KILL_SWITCH oder
// MAINTENANCE_MODE = 1/true/yes/on/enabled), nicht aus dem Code - ein
// Container-Neustart genuegt, kein Redeploy.
//
// Wirkung: `/api/*` antwortet 503 mit maschinenlesbarem Code, also startet KEIN
// KI-/Stem-/Voice-/Cloud-Auftrag mehr (jeder Kostenpfad laeuft ueber /api/ai/*,
// /api/voice/*, /api/sound/*, /api/song/*, /api/separate-stems, /api/cloud/*).
// Erreichbar bleiben bewusst `/api/health` und `/api/metrics` (sonst sieht das
// Monitoring "abgestuerzt" statt "absichtlich in Wartung") und der
// CSP-Meldeweg. SPA/Assets und der Medienweg werden weiter ausgeliefert, damit
// der Nutzer eine erklaerende Oberflaeche sieht. Socket.io: BESTEHENDE
// Verbindungen bleiben, damit Sessions ihren Zustand spiegeln und speichern
// koennen (Session-/Persistenz-Mutationen ueber den Socket laufen also weiter);
// NEUE Socket-Verbindungen lehnt der Handshake mit `maintenance` ab
// (AUDIT-2026-12-02, `maintenanceActive` in server/realtime.ts).
//
// Der Schalter wird genau EINMAL beim Start gelesen und von allen drei Wegen
// (HTTP-Sperre, Socket-Handshake, Pod-Wake) geteilt. Ein- und Ausschalten
// braucht deshalb einen Neustart; einen Halb-Zustand (Wake gesperrt, /api/*
// offen) gibt es nicht mehr.
// ---------------------------------------------------------------------------
const killSwitchOn = isKillSwitchActive(process.env);
// FLEET-P1-001: Socket.io laeuft im Wartungszustand weiter - ohne diesen Hook
// wuerde ein Session-Start trotzdem Pods wecken.
setPodWakeKillSwitch(() => killSwitchOn);
// S2-U: Startmodus der KI (AI_START_MODE=simulation|on). "simulation" ruft Vast nie
// auf; "on" prüft Schlüssel und Guthaben fail-closed, sonst bleibt AI aus.
void initAiStartModeFromEnv().then((started) => {
  if (started.startMode) console.log(`[ai-start] ${started.startMode}: ${started.message}`);
});
// FLEET-P1-012: Auto-Stop der Pods – erst Session-Checkpoint (Persistenz +
// geprüfter Snapshot), dann Terminate; Fehler gehen über die bestehende
// Alarmzustellung (kritisch → auch im Ruhe-Modus sofort).
// TODO 2.3: Health-Check der Pod-Rollen (Standard 45 s). Ausfall → Rolle aus dem
// Router; der App-Server mietet nie selbst, er fordert den Ersatz über die
// bestehende Alarmzustellung beim Lifecycle-Weg an (scripts/gpu-pods.py).
setPodHealthHooks({
  standbyExpected: podStandbyExpected, // TODO 4.1: gestoppte Abruf-Rolle ist kein Ausfall
  requestReplacement: async (pod, info) => {
    await forwardAlertTexts([`[FIRING] critical: audioMONASTRY Pod ${pod} aus dem Router genommen (${info.reason}, ${info.failures}x) – Ersatz über den Lifecycle-Weg mieten (scripts/gpu-pods.py)`]);
  },
});
startPodHealthMonitor();
setFleetAutostopHooks({
  checkpoint: () => sessionRuntime.checkpoint(),
  alarm: async (message) => {
    await forwardAlertTexts([`[FIRING] critical: audioMONASTRY Pod-Auto-Stop – ${message}`]);
  },
});
if (killSwitchOn) {
  const allowed = killSwitchAllowedPaths(CSP_REPORT_PATH);
  console.warn(
    `[kill-switch] AKTIV (ENV ${killSwitchSource(process.env)}) - /api/* gesperrt bis auf ${allowed.join(', ')}; ` +
      'keine AI-Aufrufe, keine Job-Starts.',
  );
  app.use((req: any, res: any, next: any) => {
    if (!shouldBlockRequest(req.path, allowed)) return next();
    res.setHeader('Retry-After', String(KILL_SWITCH_RETRY_AFTER_SECONDS));
    return res.status(503).json(killSwitchPayload());
  });
}

// ===========================================================================
// AUDIT-2026-10-30-P1-005 · Body-Parsing erst NACH Auth + Rate-Limit
//
// Reihenfolge ist die Aussage: Auth (oben, `app.use('/api', …)`), die
// Rate-Limiter (Health/CSP/Startup/API/expensiv/Chunk/Agent) und der
// Kill-Switch haben bereits entschieden, BEVOR irgendein Parser den Body
// anfasst. Ein anonymer Aufrufer bekommt 401/429/503, ohne dass 50 MB im
// Speicher landen; ein auf 429 gebremster Client ebenfalls.
//
//   1. `/api/master/{mix,master,analyze}`: eigener 64-MB-Parser (FIX F3). Er
//      steht VOR dem Default-Parser, damit dessen 1-MB-Deckel die Vorpruefung
//      ueber Content-Length nicht abfaengt. Die Vorpruefung nennt weiter die
//      Zahlen („erlaubt 64 MB“) - jetzt aber erst nach der Auth.
//   2. Grosse JSON-Routen (base64-Medien, siehe server/apiBodyLimits.ts).
//   3. 1-MB-Default fuer alles Uebrige.
//   4. Strukturierter Body-Fehler-Handler (400/413 als JSON, ohne Stack).
// ===========================================================================
installMasterBodyParser(app);
installApiBodyParsers(app);

// F7-Fix: Meldeweg der CSP (tokenfrei, rate-limitiert, 204 ohne Inhalt).
registerSecurityRoutes(app);
registerAuthRoutes(app);

// ARCH-P2-002: Die Betriebs-/Telemetrie-Routen liegen in server/routes/opsRoutes.ts (Factory). Registrierung an der
// Originalposition, damit die Reihenfolge relativ zu den Middleware-Ketten
// unveraendert bleibt.
registerOpsRoutes(app, {
  getSfuHealth: () => realtimeHub?.getSfuHealth() ?? null,
  STEM_MAX_JOBS,
  getActiveSocketConnections: () => realtimeHub?.getActiveSocketConnections() ?? 0,
  getStemActiveJobs,
  metrics,
  serverAuditLog,
  // F9: Die dritte Saeule des Idle-Signals — Zeitpunkt der letzten echten
  // App-Nutzung (Monitoring-Pfade zaehlen nicht, siehe server/idleSignal.ts).
  getLastAppActivityMs: () => (metrics.lastAppActivityAt > 0 ? metrics.lastAppActivityAt : null),
  // F8: Geister-Diagnose im Ops-JSON (aus dem letzten Socket-Sweep).
  getSocketLiveness: () => realtimeHub?.socketLiveness() ?? null,
});

// ARCH-P2-002: Die Media-/Info-Routen liegen in server/routes/mediaRoutes.ts
// (Factory). Registrierung an der Originalposition, damit die Reihenfolge relativ
// zu den Middleware-Ketten unveraendert bleibt.
registerMediaRoutes(app);
// J1: recordMONK-FLAC-Export (hinter derselben /api-Studio-Auth).
registerRecordExportRoutes(app);

// VISUAL-P1-001: MJPEG-Fallback fuer den Beamer (Ghostuser 6) - der Spec-Punkt
// "Fallback ohne SFU" war nie gebaut. Der Hub ist EINE Instanz pro Prozess; bei
// mehreren App-Knoten liefert der Knoten, der die Frames bekommt (Beamer-URL
// also auf denselben Knoten zeigen lassen wie die Studio-Session).
const visualFrameHub = new VisualFrameHub();
// V3 (Betreiber 2026-12-16): Renderer im vis-Pod. Die App kennt nur die gegebene
// Pod-URL; der Token bleibt hier. Nicht verdrahtet = Browser-Renderer bleibt Fallback.
const visPodBridge = new VisPodBridge({ hub: visualFrameHub, baseUrl: () => podBaseUrl('vis'), token: podToken, onActivity: () => markPodActivity('vis') });
registerVisualRoutes(app, {
  hub: visualFrameHub,
  tokenFromRequest: studioTokenFromRequest,
  safeTokenEqual,
  studioAccessToken: STUDIO_ACCESS_TOKEN,
  studioAuthOpen,
  podActive: () => visPodBridge.isActive(),
});
registerVisPodRoutes(app, {
  bridge: visPodBridge,
  // V4: Taktlage des laufenden Titels; nur auf einer ohnehin laufenden Rolle, kein Weckgrund.
  trackBeats: createTrackBeats({
    available: () => activePodIds().includes('ears') && isPodInRotation('ears'),
    analyze: async (audioBase64) => (await aiOrchestrator.providers.run('audio.analyze', 'beat-this', { audioBase64 })).result,
  }),
  // Regie der Visuals: Modellvorschläge nur auf laufenden Rollen, über den vorhandenen Modellweg samt Kostenbuch.
  direct: createVisDirector({
    llm: createVisLlm({
      runPod: async (task, model, payload, signal) => (await aiOrchestrator.providers.run(task as AiTask, model, payload, signal)).result,
      complete: (req) => llmRouter.complete(req),
      smallModel: brainModelDefaults().executor,
    }),
    visualsEnabled,
    modelAllowed: () => isRoleAllowed('brain') && !isPseudoGpuFallback(),
    running: (tier) => { const pod = tier === 'small' ? 'audio-brain' : 'brain'; return activePodIds().includes(pod) && isPodInRotation(pod); },
  }),
  mixerHolder: () => sessionRuntime.session.lockOwner('mixer'),
  loadControls: () => {
    try {
      const raw = sessionRuntime.session.storeAll()[VIS_POD_CONTROLS_STORE_KEY];
      return raw ? { ...DEFAULT_VIS_POD_CONTROLS, ...(JSON.parse(raw) as Partial<VisPodControls>) } : DEFAULT_VIS_POD_CONTROLS;
    } catch {
      return DEFAULT_VIS_POD_CONTROLS;
    }
  },
  saveControls: (controls, userId) => { sessionRuntime.session.storeSet(VIS_POD_CONTROLS_STORE_KEY, JSON.stringify(controls), userId); },
  tokenFromRequest: studioTokenFromRequest,
  safeTokenEqual,
  studioAccessToken: STUDIO_ACCESS_TOKEN,
  studioAuthOpen,
});

// ===========================================================================
// Externe Cloud-Anbindung (Supabase + Cloudflare R2)
// ===========================================================================
// Ergänzende Endpunkte für die externe Sample-/Musik-Datenbank:
//   GET  /api/cloud/health   → Konfiguration/Aufrufstatus (Supabase, R2)
//   POST /api/cloud/sync     → Seeds die eingebauten Presets in Supabase
// Betrieb nur, wenn die Keys in `.env` gesetzt sind (andernfalls melden die
// Endpunkte 'not-configured' – die App bleibt weiterhin voll offline-fähig).

// ARCH-P2-002: Die Handler liegen in server/routes/cloudRoutes.ts (Factory).
// Die Registrierung bleibt an dieser Stelle, damit die Reihenfolge relativ zu
// den oben gesetzten Middleware-/Rate-Limit-Ketten unveraendert ist.
registerCloudRoutes(app);
// ===========================================================================
// Lokale, cloud-freie Endpunkte
// Diese Endpunkte halten die Frontend-Funktionen (KI-Komposition, Stems,
// Voice) am Laufen, ohne externe Cloud-Anbieter zu nutzen.
//
// Hinweis: Falls spaeter ein echter Backend-Service (z.B. services/backend-core
// mit eigenem Host) betrieben wird, kann hier ein Proxy eingebaut werden.
// ===========================================================================

// ARCH-P2-002: Die /api/ai-Routen liegen in server/routes/aiRoutes.ts (Factory).
// Die Registrierung bleibt an dieser Stelle, damit die Reihenfolge relativ zu den
// Middleware-/Rate-Limit-Ketten unveraendert ist.
// Vast aus: Befehle verstehen und Audio messen auf der eigenen CPU.
startAiSimulation();
registerAiRoutes(app, {
  metrics,
  // DROP-P1-001: Drop-Audio nur fuer den Halter von dropMONK (serverautoritativer Lock).
  lockOwner: (pluginId) => sessionRuntime.session.lockOwner(pluginId),
  // TODO 2.6 I3: Drop-Längen in der Projekt-Taktart (gleiche Quelle wie Automation/Capture).
  projectTimeSignature: () => (sessionRuntime.session.getPluginSettings('mixer')?.settings as { desk?: { timeSig?: unknown } } | undefined)?.desk?.timeSig,
});

// AI-P1-006: aiMONK-Agent-Loop (planen -> ausfuehren -> pruefen) mit Abbruch,
// Wiederaufnahme und Kostenausweis. Der Loop selbst ist `MoaAgent.run` (seit
// AI-P1-003 P5 im Einsatz, siehe VoiceControlService) - hier kommt der
// persistente Lauf darum herum: `ResumableAgentRunner` schreibt jeden Lauf auf
// Platte, bricht kooperativ ab und setzt beim Originalplan fort.
// Serverseitige Laeufe planen gegen die MCP-WERKZEUGE und fuehren sie auch aus
// (AI-P1-006): der Server hat keine Plugin-Registry (die lebt im Browser), dafuer
// aber echte Werkzeuge - session.getState, runtime.status, fleet.status,
// models.list, sample.search. Der Katalog wird aus der Werkzeugliste abgeleitet,
// deshalb kann der Planer nichts planen, was nicht ausfuehrbar ist.
const agentAllowExecutionTools = process.env.AI_AGENT_ALLOW_EXECUTION_TOOLS === '1';
const agentPlanCatalog = catalogFromMcpTools(aiOrchestrator.mcp.listTools(), {
  allowExecution: agentAllowExecutionTools,
});
const serverAgent = new MoaAgent(
  undefined, // Standard-LLM-Pfad (clientLlm -> llmRouter)
  createMcpAgentExecutor({ mcp: aiOrchestrator.mcp, allowExecution: agentAllowExecutionTools }),
  undefined, // Kostenschaetzung (Default)
  undefined, // Zeitlimit (Default/Env)
  agentPlanCatalog,
);
console.log(`[agent] serverseitige Werkzeuge: ${agentPlanCatalog || '(keine)'}`);
registerAgentRoutes(app, { runner: new ResumableAgentRunner({ agent: serverAgent }) });

// ARCH-P2-002: Die Stem-Separation liegen in server/routes/stemRoutes.ts (Factory). Registrierung an der
// Originalposition, damit die Reihenfolge relativ zu den Middleware-Ketten
// unveraendert bleibt.
registerStemRoutes(app, {
  STEM_MAX_JOBS,
  metrics,
  parseMultipartStream,
});

// ===========================================================================
// master-player (nativer Mixing/Mastering-Dienst, FFmpeg+NumPy)
//   POST /api/master/mix     → Spuren mischen (Gain/Pan/3-Band-EQ)
//   POST /api/master/master  → Mastering-Kette (EQ/Kompressor/Limiter/LUFS)
//   POST /api/master/analyze → Peak/RMS/LUFS/True-Peak/LRA
//   GET  /api/master/health  → Service-Healthcheck
// Der Dienst läuft separat (docker-compose: master-player, Port 8000 intern).
// ===========================================================================
const getMasterPlayerUrl = () =>
  (process.env.MASTER_PLAYER_URL || '').trim() ||
  'http://master-player:8000'; // NOSONAR: interner Docker-Netzwerk-Endpunkt ohne TLS

// LEGO-P1-001: Musik-Kontext-Werkzeuge (music.lego/extract/complete/repaint)
// loesen Vorspuren aus der Server-Bibliothek auf und speichern jede Ausgabe
// still ueber denselben Pfad wie ein Upload.
aiOrchestrator.attachMusicLibrary(createMusicLibraryAdapter({ getMasterPlayerUrl }));

// ARCH-P2-002: Die Admin-/Debug-Route liegt in server/routes/adminRoutes.ts
// (Factory). Registrierung an der Originalposition, damit die Reihenfolge relativ
// zu den Middleware-Ketten unveraendert bleibt.
registerAdminRoutes(app, {
  getStemActiveJobs,
  metrics,
  safeTokenEqual,
});

// ARCH-P2-002: Die Handler liegen in server/routes/sessionRoutes.ts (Factory).
// Die Dependencies greifen live auf den Module-Scope zu - insbesondere
// serverIo, das erst beim Socket-Aufbau gesetzt wird (weiter unten) und
// deshalb als Getter uebergeben wird, nicht als Wertkopie.
registerSessionRoutes(app, {
  isProductionEnv,
  // F8: zweites Schloss (AUDIOMONASTRY_TEST_RESET=1) — siehe Definition oben.
  testResetEnabled,
  studioAccessToken: STUDIO_ACCESS_TOKEN,
  tokenFromRequest: studioTokenFromRequest,
  safeTokenEqual,
  newSession: () => new AuthoritativeSession({ lockTtlMs: PLUGIN_LOCK_TTL_MS }),
  // BEFUND 2026-10-06: Der Reset tauscht die Session aus und hinterlaesst
  // `locks: []` - mixerMONK hat danach KEINEN Halter. `ensureHolder` laeuft
  // sonst nur beim Socket-Beitritt (realtime.ts), ein bereits verbundener
  // Client bekommt also nie einen. Folge: `pluginPanelOpen('mixer', ...)` ist
  // false, der Mixer bleibt auf "Wird gerade vergeben."/81 px statt seine
  // Bedienflaeche aufzubauen (gemessen im visuellen Lauf: erwartet >400 px).
  // Der Halter wird deshalb auf der FRISCHEN Session vergeben - an das aelteste
  // anwesende Mitglied, genau die Regel aus UI2-P0-001.
  ensureSessionHolders: (_session) => {
    // Die Mitgliederliste kennt nur der Realtime-Hub (Socket-Scope). Er vergibt
    // den Halter auf der frischen Session und broadcastet das an den Raum.
    // Hier wird auf der ihm uebergebenen Session gearbeitet, damit der Zustand
    // schon beim Austausch stimmt.
    return serverIo ? realtimeHub!.ensureMixerHolderNow() : null;
  },
  // F8: Der Rueck-Lesebeleg des Resets braucht die LIVE-Sicht (nach dem
  // Austausch) — eine Wertkopie wuerde den alten Zustand beschreiben.
  getSession: () => sessionRuntime.session,
  replaceSession: (session) => {
    sessionRuntime.setSession(session);
  },
  // F8: Der frische Zustand wird sofort persistiert. Ohne diesen Schritt koennte
  // ein Neustart unmittelbar nach dem Reset den ALTEN Zustand aus Redis/Snapshot
  // laden — der Reset waere dann nur bis zum naechsten Start gueltig.
  persistSession: () => {
    sessionRuntime.persist();
  },
  // Der Save-Timer liegt in der Laufzeit; `stop()` bricht ihn ab. Frueher stand
  // hier eine eigene Kopie der Timer-Verwaltung - die zweite Stelle war genau
  // die Art von Zustand, die diese Zerlegung aufloest.
  clearSaveTimer: () => {
    sessionRuntime.stopSaveTimer();
  },
  get serverIo() {
    return serverIo;
  },
  uploadToR2: uploadSampleToR2,
});

// ARCH-P2-002: Die /api/master-Routen liegen in server/routes/masterRoutes.ts
// (Factory). Registrierung an der Originalposition, damit die Reihenfolge relativ
// zu den Middleware-Ketten unveraendert bleibt.
registerMasterRoutes(app, { getMasterPlayerUrl });

// P-8: Bewährter Streaming-Multipart-Parser (busboy). Prüft die Dateigröße
// WÄHREND des Streamens (kein unbegrenztes RAM-Puffern, P-2-Fix) und kommt
// mit quoted Boundaries/Parametern korrekt zurecht.
function parseMultipartStream(
  req: import('http').IncomingMessage,
  maxFileBytes: number,
): Promise<{ fields: Record<string, string>; files: { name: string; filename: string; contentType: string; data: Buffer }[] }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fields: Record<string, string> = {};
    const files: { name: string; filename: string; contentType: string; data: Buffer }[] = [];
    // FA-P0-3 / D14: 1 Datei + Summenlimit (Defense-in-Depth gegen RAM-Exploit).
    let totalFileBytes = 0;
    let fileCount = 0;

    // busboy v1 exportiert eine Factory-Funktion (keinen Konstruktor).
    const BusboyFactory = ((BusboyModule as any).default ?? BusboyModule) as unknown as (opts: {
      headers: import('http').IncomingHttpHeaders;
      limits: { fileSize: number; files: number; fields: number; fieldSize: number };
    }) => import('stream').Writable & {
      on(event: 'field', cb: (name: string, value: string) => void): unknown;
      on(event: 'file', cb: (name: string, stream: import('stream').Readable, info: { filename: string; mimeType: string }) => void): unknown;
      on(event: 'limit' | 'error' | 'close', cb: (arg?: any) => void): unknown;
    };
    const bb = BusboyFactory({
      headers: req.headers as import('http').IncomingHttpHeaders,
      limits: { fileSize: maxFileBytes, files: 1, fields: 20, fieldSize: 64 * 1024 },
    });

    bb.on('field', (name: string, value: string) => {
      fields[name] = value;
    });

    bb.on('file', (name: string, stream: import('stream').Readable, info: { filename: string; mimeType: string }) => {
      fileCount += 1;
      if (fileCount > 1) {
        if (!settled) {
          settled = true;
          reject(new Error('Nur 1 Audio-Datei pro Upload erlaubt.'));
          req.destroy();
        }
        return;
      }
      let chunks: Buffer[] = [];
      // Rest nur noch verwerfen statt die Verbindung zu kappen: sonst sieht der
      // Browser einen Netzfehler und nie den Grund (413).
      const tooLarge = () => {
        chunks = [];
        if (settled) return;
        settled = true;
        req.unpipe(bb);
        req.resume();
        reject(new UploadTooLargeError(maxFileBytes));
      };
      stream.on('data', (c: Buffer) => {
        if (settled) return;
        totalFileBytes += c.length;
        if (totalFileBytes > maxFileBytes) return tooLarge();
        chunks.push(c);
      });
      stream.on('limit', tooLarge);
      // Mit bb.destroy() (Abriss) endet auch der Dateistrom mit Fehler.
      stream.on('error', () => { chunks = []; });
      stream.on('end', () => {
        if (settled) return;
        files.push({
          name,
          filename: info.filename || 'upload.bin',
          contentType: info.mimeType || 'application/octet-stream',
          data: Buffer.concat(chunks),
        });
      });
    });

    bb.on('error', (e: Error) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    bb.on('close', () => {
      if (!settled) {
        settled = true;
        resolve({ fields, files });
      }
    });

    // Reißt die Verbindung mitten im Upload ab, meldet `pipe` das nicht: ohne diesen
    // Abschluss hinge der Aufrufer ewig (Stem-Warteschlange blieb belegt, Puffer im RAM).
    req.once('close', () => {
      if (settled || req.complete) return;
      settled = true;
      req.unpipe(bb);
      bb.destroy();
      reject(new Error('Upload abgebrochen.'));
    });

    req.pipe(bb);
  });
}

// ARCH-P2-002: Die Upload-Route liegen in server/routes/uploadRoutes.ts (Factory). Registrierung an der
// Originalposition, damit die Reihenfolge relativ zu den Middleware-Ketten
// unveraendert bleibt.
registerMediaProxyRoutes(app);
registerUploadRoutes(app, {
  getMasterPlayerUrl,
  parseMultipartStream,
});

// ARCH-P2-002: Die Voice-Familie (/api/voice, /api/sound, /api/song) liegt in
// server/routes/voiceRoutes.ts (Factory). Registrierung an der Originalposition,
// damit die Reihenfolge relativ zu den Middleware-Ketten unveraendert bleibt.
registerVoiceRoutes(app);

// ===========================================================================
// Static Asset delivery (Vite dev / production dist)
// ===========================================================================
let activeMainDecodes = 0;
app.post('/api/main-audio/decode', express.raw({type:'application/octet-stream',limit:'16mb'}), async (req, res) => {
  if (activeMainDecodes >= 2) { res.status(429).json({error:'Decoder busy'}); return; }
  const rate = Number(req.query.sampleRate ?? 96000);
  if (![48000,96000,192000].includes(rate) || !Buffer.isBuffer(req.body)) { res.status(400).json({error:'PCM rate or binary audio input invalid'}); return; }
  activeMainDecodes++;
  try {
    const result=await decodeBackendAudio(req.body,{sampleRate:rate as BackendMainRate,maxOutputBytes:64*1024*1024,timeoutMs:30000});
    res.set({'Content-Type':'application/octet-stream','X-Audio-Sample-Rate':String(result.sampleRate),'X-Audio-Frames':String(result.frames),'X-Audio-Format':'s24le','X-Audio-Channels':'2'}).send(result.pcm);
  } catch (cause) { res.status(422).json({error:cause instanceof AudioDecodeError?cause.code:'DECODE_FAILED'}); }
  finally { activeMainDecodes--; }
});

async function startServer(port: number = PORT): Promise<{ httpServer: http.Server; io: unknown } | null> {
  // ---------------------------------------------------------------------------
  // PROD-P0-005: Impressum und Datenschutz als oeffentliche Seiten.
  //
  // Gemessen: die Token-Sperre haengt nur an `app.use('/api', …)` (oben), die
  // Auth-Middleware greift fuer diese Pfade also gar nicht - sie brauchen nur
  // einen Handler VOR den Static-Zweigen, sonst liefert der SPA-Fallback die
  // Studio-Oberflaeche aus. Die Angaben kommen aus LEGAL_*-Variablen; fehlende
  // Pflichtangaben werden auf der Seite sichtbar angezeigt, statt eine leere
  // oder erfundene Anschrift zu behaupten.
  // ---------------------------------------------------------------------------
  registerLegalRoutes(app, process.env as Record<string, string | undefined>);

  // Studio-Anmeldung am App-Server (vorher nur im Portal-Worker, der seit dem
  // Domainwechsel keine Route mehr hat). Details: server/studioLogin.ts.
  const requireStudioLogin = registerStudioLoginRoutes(app, {
    disabled: studioAuthOpen || studioTokenMissing,
    secureCookie: isProductionEnv,
    legalLinks: !isPrivateMode(process.env as Record<string, string | undefined>),
    ttlS: Number(process.env.STUDIO_SESSION_TTL_S) || STUDIO_LOGIN_DEFAULT_TTL_S,
    checkAccessToken: (candidate) => safeTokenEqual(candidate, STUDIO_ACCESS_TOKEN),
    signSession: async ({ ttlS, sub }) =>
      STUDIO_SESSION_SECRET ? signStudioSession(STUDIO_SESSION_SECRET, { ttlS, sub }) : null,
    isAuthenticated: hasStudioAccess,
  });
  if (isProductionEnv) {
    const legalWarning = legalStartupWarning(process.env as Record<string, string | undefined>);
    if (legalWarning) console.error(legalWarning);
  }

  // ---------------------------------------------------------------------------
  // PROD-P1-006: Zugriffsschutz fuer die Demo-Tracks unter /music.
  //
  // Gemessen (2026-09-23): `dist/music` ist ein SYMLINK auf `public/music`
  // (`ls -la dist/music`), und `express.static(distPath)` (unten) folgt ihm.
  // Ohne diese Sperre liefert jedes Produktions- und jedes Dev-Host die 45
  // fremdrechtlichen Tracks ohne Anmeldung aus - an /api vorbei, weil die
  // Auth-Middleware nur auf `/api` haengt.
  //
  // Die Regel ist dieselbe wie fuer die API (gueltiger Studio-Zugang), nur die
  // Quellen sind breiter, weil `<audio>` keine eigenen Header setzen kann:
  // Header, `?token=` und das `studio`-Cookie (Normalfall im Browser).
  // Registriert VOR beiden Static-Zweigen (Vite-Dev unten, dist-Prod darunter),
  // damit kein Static-Handler daran vorbeikommt.
  // ---------------------------------------------------------------------------
  app.use(async (req: any, res: any, next: any) => {
    if (!isProtectedMediaPath(req.path)) return next();
    const headerToken = String(req.headers?.['x-studio-token'] ?? '');
    const cookieToken = tokenFromCookieHeader(req.headers?.cookie);
    const queryToken = tokenFromQueryString(req.query) || tokenFromQueryString(req.originalUrl);
    // Die Signaturpruefung des Session-Tokens ist asynchron und laeuft nur,
    // wenn ueberhaupt ein Token vorliegt, das wie eines aussieht.
    const maybeSession =
      [headerToken, queryToken, cookieToken].find((t) => t !== '' && looksLikeStudioSession(t)) ?? '';
    const sessionTokenValid =
      maybeSession !== '' && !studioAuthOpen && !studioTokenMissing
        ? await verifyStudioSession(maybeSession, STUDIO_SESSION_SECRET)
        : false;
    const decision = decideMediaAccess(
      { headerToken, queryToken, cookieToken },
      { studioTokenMissing, studioAuthOpen, accessToken: STUDIO_ACCESS_TOKEN },
      sessionTokenValid,
    );
    // Nie in gemeinsamen Caches ablegen: der Inhalt haengt am Cookie.
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('Vary', 'Cookie');
    if (isMediaAccessDenied(decision)) {
      // Fehlender Studio-Token in der Konfiguration ist fail-closed (503),
      // alles andere ist eine fehlende Berechtigung (401).
      const notConfigured = decision.status === 503;
      return res
        .status(decision.status)
        .json(
          notConfigured
            ? { error: 'server not configured', code: decision.code }
            : { error: 'unauthorized', code: decision.code },
        );
    }
    return next();
  });

  if (process.env.NODE_ENV !== 'production') {
    // Lazy-Import: vite ist eine Dev-Dependency und darf im Produktions-Image
    // (npm prune --omit=dev) fehlen.
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    // Dev: ONNX-Modelle mit korrektem MIME vor Vite ausliefern (sonst leerer
    // Content-Type; onnxruntime-web erwartet octet-stream/arraybuffer).
    app.use('/models', express.static(path.join(process.cwd(), 'public/models'), {
      setHeaders: (res, p) => {
        if (p.endsWith('.onnx')) res.setHeader('Content-Type', 'application/octet-stream');
      },
    }));

    // Dev-Fix: Die AudioWorklet-Dateien werden von build-worklets.mjs nach
    // `public/worklets` (für Vite Dev) UND `dist/worklets` (für Prod) gebaut.
    // Wir servieren /worklets EXPLIZIT VOR vite.middlewares, damit /worklets/*.js
    // echtes JS bekommt und NICHT vom Vite-SPA-Fallback als index.html geliefert
    // wird (sonst: addModule -> 'SyntaxError: expected expression, got <').
    const workletsDirs = [
      path.join(process.cwd(), 'public/worklets'),
      path.join(process.cwd(), 'dist/worklets'),
    ];
    for (const dir of workletsDirs) {
      app.use('/worklets', express.static(dir, {
        setHeaders: (res, p) => {
          if (p.endsWith('.js') || p.endsWith('.mjs')) {
            res.setHeader('Content-Type', 'application/javascript');
          }
        },
      }));
    }

    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath, {
      setHeaders: (res, p) => {
        if (p.endsWith('.js') || p.endsWith('.mjs')) {
          res.setHeader('Content-Type', 'application/javascript');
        }
        if (p.endsWith('.wasm')) {
          res.setHeader('Content-Type', 'application/wasm');
        }
        if (p.endsWith('.onnx')) {
          res.setHeader('Content-Type', 'application/octet-stream');
        }
        // Cache-Strategie: gehashte Vite-Assets unbegrenzt cachen (immutable),
        // alles andere (inkl. index.html) kurz validieren lassen.
        const isHashedAsset = /[-.][a-zA-Z0-9_-]{8,}\./.test(p) && /\.(?:js|css|wasm|png|webp|woff2?)$/.test(p);
        if (p.includes('/assets/') && isHashedAsset) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      }
    }));
    app.get('*', requireStudioLogin, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const mainRate = Number(process.env.BACKEND_MAIN_SAMPLE_RATE ?? 96000);
  if (!BACKEND_MAIN_RATES.includes(mainRate as BackendMainRate)) throw new Error('BACKEND_MAIN_SAMPLE_RATE must be 48000, 96000 or 192000');

  const server = http.createServer(app);

  // ARCH-P2-002: Socket.io-Signalisierung, Session-Raum, Locks, Plugin-State,
  // Main-Out-Ownership, Telemetrie und der optionale SFU liegen in
  // server/realtime.ts. Hier wird die Schicht nur noch verdrahtet.
  const hub = await createRealtimeHub(server, {
    sessionRuntime,
    addServerAudit,
    resolveSessionMainOutUserId,
    pluginLockTtlMs: PLUGIN_LOCK_TTL_MS,
    studioTokenMissing,
    studioAuthOpen,
    studioAccessToken: STUDIO_ACCESS_TOKEN,
    studioSessionSecret: STUDIO_SESSION_SECRET,
    safeTokenEqual,
    looksLikeStudioSession,
    verifyStudioSession,
    // RT-AUDIT-P1-015: Brain warm halten, solange Nutzer im Studio sind.
    onPresenceChange: (members) => {
      // FLEET-P1-012: Praesenz zaehlt als Aktivitaet (nicht nur der erste Join) und
      // sperrt den Leerlauf-Aufraeumer, solange jemand im Studio ist.
      noteStudioPresence(members);
      onStudioPresence(members)?.catch(() => { /* geloggt in fleetWake */ });
    },
    // FLEET-P1-001: stemMONK gestartet → RP5 stems wecken (Hintergrund).
    onPluginActivity: (pluginId) => {
      onPluginActivity(pluginId)?.catch(() => { /* geloggt in podStartTriggers */ });
    },
    // AUDIT-2026-12-02: Wartungszustand sperrt neue Socket-Verbindungen.
    maintenanceActive: () => killSwitchOn,
  });
  serverIo = hub.io;
  realtimeHub = hub;

  const mainAccess = attachBackendMainAccess(hub.io, {
    resolveLockOwner: id => sessionRuntime.resolveLockOwner(id),
    resolveMode: id => sessionRuntime.session.snapshot().modules[id]?.state,
    validateDelegation: (proof, actor, target) => sessionRuntime.delegations.valid(proof, actor, target),
    titleContributor: id => deskTitleContributor(sessionRuntime.session, id),
    // TODO 3.2: authority events invalidate the backend-Main authorization cache.
    authorityEvents: listener => sessionRuntime.onAuthorityChange(listener),
    // TODO 3.2: fail-closed, solange der Redis-Lockspiegel auf Prozessspeicher zurückgefallen ist.
    lockMirrorFresh: () => sessionRuntime.lockBackend() !== 'redis-degraded',
    // R16 §P2: the backend Main monitor is the finished mix (with mastering). Only the
    // mixerMONK holder and the masterMONK holder may listen to it.
    authorizeMonitor: async userId => {
      if (await sessionRuntime.resolveLockOwner('mixer') === userId) return true;
      return await sessionRuntime.resolveLockOwner('master') === userId;
    },
    confirmAuthority: principal => {
      const plugin = principal.plugin;
      if (!plugin) return false;
      const titleHolder = deskTitleContributor(sessionRuntime.session, plugin);
      if (titleHolder !== null) return !principal.delegation && titleHolder === principal.userId;
      const mode = sessionRuntime.session.snapshot().modules[plugin]?.state;
      return mode === 'PRO' && !principal.delegation
        ? sessionRuntime.session.lockOwner(plugin) === principal.userId
        : mode === 'AUTO_AI' && Boolean(principal.delegation)
          && sessionRuntime.delegations.valid(principal.delegation, principal.userId, plugin);
    },
  });
  const mainEncoding = process.env.BACKEND_MAIN_ENCODING ?? 'auto';
  if (mainEncoding !== 'auto' && mainEncoding !== 'flac' && mainEncoding !== 'pcm24') throw new Error('Invalid BACKEND_MAIN_ENCODING');
  const backendMain = attachBackendMainTransport(server, {...mainAccess, encoding: mainEncoding, sampleRate: () => mainRate as BackendMainRate,
    processorSnapshot: () => mainProcessorSnapshot(sessionRuntime.session, sessionRuntime.delegations),
    // Mastergraph und masterMONK zeigen bei allen Mitgliedern dieselbe Messung des fertigen Main.
    onTelemetry: (session, value) => { hub.io.to(`session:${session}`).volatile.emit('waveform-peak', value); },
    speakerOutput: () => speakerOutputState(sessionRuntime.session),
  });
  server.once('close', () => { backendMain.close(); mainAccess.close(); });


  await new Promise<void>((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      console.log(`audioMONASTRY running on http://0.0.0.0:${port}`);
      resolve();
    });
  });

  // Eine R2-Schreibprobe beim Start, damit GET /api/cloud/health (rein lesend)
  // einen Stand hat. Im Hintergrund; Fehler meldet runR2HealthCheck selbst.
  if (process.env.VITEST !== 'true' && process.env.NODE_ENV !== 'test') {
    void cloudHealth({ r2: 'ttl' }).catch((e) => console.warn('[cloud] R2-Startprobe fehlgeschlagen:', e));
  }

  // AI-P1-007: MOS-Hörerwertungen aus der Persistenz zurückholen, damit ein
  // Neustart sie nicht mehr verliert (live belegt 2026-09-17: sechs Wertungen
  // waren nach dem Neustart weg). Bewusst awaited – der Zustand ist ab dem
  // ersten Request korrekt; Fehler sind nicht fatal (loadEvaluations fängt).
  try {
    const restored = await mosHarness.loadPersisted();
    if (restored.loaded > 0) {
      console.log(`[mos] ${restored.loaded} Hörerwertungen aus der Persistenz geladen (${restored.total} gesamt)`);
    }
  } catch (e) {
    console.warn('[mos] Laden der Hörerwertungen fehlgeschlagen:', (e as Error).message);
  }

  // INFRA-AI-003: Prompt-Versionen aus der Persistenz in den Store holen. Vorher
  // las kein Produktionspfad den Store – eine „optimierte" Version (iterate:prompts)
  // blieb ein DB-Eintrag und erreichte nie einen echten Plan-Aufruf. Bewusst
  // awaited wie oben; ohne Supabase bleibt der Store leer und es gilt die Konstante.
  try {
    const promptRows = await aiPersistence.loadSystemPrompts();
    const loaded = promptStore.hydrate(promptRows);
    if (loaded > 0) {
      console.log(`[ai] ${loaded} Prompt-Version(en) aus der Persistenz in den Store geladen`);
    }
  } catch (e) {
    console.warn('[ai] Laden der Prompt-Versionen fehlgeschlagen:', (e as Error).message);
  }
  return { httpServer: server, io: hub.io };
}

export { app, startServer };

if (
  process.env.VITEST !== 'true' &&
  process.env.NODE_ENV !== 'test' &&
  process.env.AUDIOMONASTRY_NO_AUTOSTART !== '1'
) {
  startServer();
}
