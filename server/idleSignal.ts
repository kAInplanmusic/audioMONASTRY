/**
 * audioMONASTRY · Idle-Shutdown-SignAL (F9-Fix)
 * ============================================
 * Befund (docs/FIXPLAN_2026-09-20_externer_apptest.md, F9): Das Idle-Shutdown-
 * Signal des Hetzner-Timers feuerte gegen ein **Primärsignal, das strukturell
 * immer 0 war**; das Log zeigte ausnahmslos `ONLINE=0`.
 *
 * Wie das Signal bisher gebildet wurde (Belegstelle, Vorzustand):
 * `scripts/hetzner/systemd/idle-check.sh`, Zeilen 35-38 -
 *   `curl -fsS --max-time 5 http://127.0.0.1/api/online | awk -F'"online":' ...`
 * Zwei strukturelle Fehler in EINER Zeile:
 *   * Port 80 = Caddy, und Caddy antwortet einem Klartext-`http://`-Aufruf mit
 *     **308** auf https — der Body ist leer, `awk` liest nichts und druckt die 0
 *     des `END`-Blocks. Exit-Code bleibt 0, der Fehler ist unsichtbar.
 *   * In Produktion verlangt `/api/online` den Studio-/Scrape-Token. Ohne Token
 *     kommt ein **401**; mit `-f` schlägt curl fehl, `|| echo 0` setzt ebenfalls 0.
 * Ergebnis: `ONLINE=0` in jeder Zeile. Die Entscheidung hing faktisch allein an
 * `HTTP_ACTIVE` (etablierte TCP-Verbindungen auf 80/443/8080) — also an
 * Keep-Alive-Verbindungen von Monitoring/Caddy, nicht an App-Nutzung.
 *
 * Dieses Modul macht daraus EINE reine, testbare Entscheidung:
 *   idle  ⇔  keine offenen Sockets
 *        UND kein aktiver Socket-Client (`/api/online`)
 *        UND kein erfolgreicher App-Request mit Studio-Zugang innerhalb der Schwelle
 *        UND keine SSH-Session/kein Last-/Container-Job
 * Ist das App-Signal nicht lesbar (kein 200), lautet der Verdikt `unknown`:
 * **kein Shutdown** (fail-safe) — lieber eine Nacht Kosten als eine laufende
 * Session abschießen.
 */
import type { SocketLivenessEvaluation } from './socketLiveness.ts';

/** Fallback-Schwelle, wenn weder Request noch Env eine nennen. */
export const DEFAULT_IDLE_SHUTDOWN_MINUTES = 30;

/**
 * Pfade, die KEINE App-Nutzung sind: Monitoring, Alarme und der Idle-Abruf
 * selbst. Sie dürfen den Zeitstempel "letzte echte App-Nutzung" nicht
 * weiterschieben — sonst hält sich die Instanz über Prometheus-Scrapes selbst
 * wach (der Beobachtungsfall aus F9 in der Gegenrichtung).
 */
const IDLE_MONITORING_PATHS: readonly string[] = [
  '/api/health',
  '/api/metrics',
  '/api/online',
  '/api/idle-signal',
  '/api/audit',
  '/api/security/csp-report',
  '/api/alerts/webhook',
  // Lifecycle-Worker, jede Minute: sonst ginge die App nie in den Leerlauf und die Flotte nie auf 0 EUR.
  '/api/ai/fleet/worker-report',
  '/api/ai/fleet/pod-endpoints',
  '/api/ai/fleet/power-report',
  '/api/ai/fleet/host-memory',
];

/** Ist dieser Request eine echte App-Nutzung? (Pfadvergleich ohne Query.) */
export function isAppActivityRequest(method: string, pathOrUrl: string): boolean {
  const method_ = String(method || '').toUpperCase();
  if (method_ === 'HEAD' || method_ === 'OPTIONS') return false;
  const path = String(pathOrUrl || '').split('?')[0];
  if (!path) return false;
  if (method_ === 'GET' && ['/api/ai/fleet/status','/api/ai/fleet/power','/api/ai/fleet/routing','/api/ai/mode','/api/ai/models',
    '/api/cloud/health','/api/webrtc-config'].includes(path)) return false;
  return !IDLE_MONITORING_PATHS.includes(path);
}

/**
 * Zählt dieser beantwortete Request als Nutzung? Nur mit gültigem Studio-Zugang: `/login` antwortet
 * jedem mit 200 und `/` mit 302, Scanner und Zertifikatsprüfungen hielten app-1 so dauerhaft wach
 * (Live-Test 2026-12-27). Die Zugangsprüfung läuft nur, wenn der Request sonst zählen würde.
 */
export async function countsAsAppUse(
  request: { method: string; url: string; statusCode: number },
  hasAccess: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (request.statusCode >= 400 || !isAppActivityRequest(request.method, request.url)) return false;
  return hasAccess();
}

export interface IdleSignalFacts {
  nowMs: number;
  /** Aktive Socket.io-Verbindungen (Registry-Wahrheit, siehe socketLiveness.ts). */
  onlineSockets: number;
  /** Host-Ebene: etablierte TCP-Verbindungen auf App-/Proxy-Ports (`ss`). */
  openSockets: number;
  sshSessions: number;
  load1: number;
  busyContainers: number;
  /** Actual running/queued application work; monitoring is not work. */
  activeJobs?: number;
  /** Letzter erfolgreicher App-Request (ms epoch); null = seit Prozessstart keiner. */
  lastActivityAtMs: number | null;
  /** Prozessstart — Fallback-Zeitbasis, wenn noch kein Request ankam. */
  startedAtMs: number;
  idleThresholdMs: number;
  /** War das App-Signal lesbar (HTTP 200)? false ⇒ verdict 'unknown'. */
  signalOk: boolean;
}

type IdleVerdict = 'active' | 'idle' | 'unknown';

export interface IdleSignalEvaluation {
  verdict: IdleVerdict;
  /** true nur bei verdict === 'idle'. */
  idle: boolean;
  /** Was gerade "aktiv" gemeldet hat — im Log nachlesbar. */
  reasons: string[];
  /** Alter des letzten erfolgreichen App-Requests in ms. */
  activityAgeMs: number;
}

const seconds = (ms: number): number => Math.max(0, Math.round(ms / 1000));

/**
 * Reine Bewertung EINES Zeitpunkts: ist gerade Nutzung messbar?
 * `unknown` = das primäre Signal war nicht lesbar (fail-safe, kein Shutdown).
 */
export function evaluateIdleSignal(facts: IdleSignalFacts): IdleSignalEvaluation {
  const ageMs = Math.max(0, facts.nowMs - (facts.lastActivityAtMs ?? facts.startedAtMs));
  if (!facts.signalOk) {
    return { verdict: 'unknown', idle: false, reasons: ['app-signal-unreadable'], activityAgeMs: ageMs };
  }

  const reasons: string[] = [];
  if ((facts.activeJobs ?? 0) > 0) reasons.push(`active-jobs=${facts.activeJobs}`);
  if (facts.onlineSockets > 0) reasons.push(`online-sockets=${facts.onlineSockets}`);
  if (facts.openSockets > 0) reasons.push(`offene-sockets=${facts.openSockets}`);
  if (facts.sshSessions > 0) reasons.push(`ssh-sessions=${facts.sshSessions}`);
  if (facts.load1 >= 1) reasons.push(`load1=${facts.load1}`);
  if (facts.busyContainers > 0) reasons.push(`busy-containers=${facts.busyContainers}`);
  if (ageMs < facts.idleThresholdMs) reasons.push(`request-vor-${seconds(ageMs)}s`);

  if (reasons.length > 0) return { verdict: 'active', idle: false, reasons, activityAgeMs: ageMs };
  return { verdict: 'idle', idle: true, reasons: ['keine-nutzung'], activityAgeMs: ageMs };
}

export interface IdleDecisionInput {
  evaluation: IdleSignalEvaluation;
  idleForMs: number;
  idleThresholdMs: number;
}

export interface IdleDecision {
  shutdown: boolean;
  reason: string;
}

/** Reine Entscheidung: Shutdown nur bei idle UND voller Schwelle. */
export function decideIdleShutdown(input: IdleDecisionInput): IdleDecision {
  if (input.evaluation.verdict === 'unknown') {
    return { shutdown: false, reason: 'app-signal-unlesbar (fail-safe: kein Shutdown)' };
  }
  if (!input.evaluation.idle) {
    return { shutdown: false, reason: `aktiv: ${input.evaluation.reasons.join(', ')}` };
  }
  if (input.idleForMs < input.idleThresholdMs) {
    return {
      shutdown: false,
      reason: `idle seit ${seconds(input.idleForMs)}s < Schwelle ${seconds(input.idleThresholdMs)}s`,
    };
  }
  return { shutdown: true, reason: `idle seit ${seconds(input.idleForMs)}s >= Schwelle ${seconds(input.idleThresholdMs)}s` };
}

export interface IdleLogInput {
  nowMs: number;
  facts: IdleSignalFacts;
  evaluation: IdleSignalEvaluation;
  idleForMs: number;
  decision: IdleDecision;
}

const iso = (ms: number | null): string => (ms === null ? 'nie' : new Date(ms).toISOString());

/**
 * Eine Log-Zeile mit ECHTEN Zahlen und Zeitstempeln — genau das fehlte im
 * Vorzustand (`ONLINE=0` ohne Aussage, ohne HTTP-Status, ohne Zeitbezug).
 * Aufbau bewusst stabil: `field=value`, damit grep/Auswertung greift.
 */
export function formatIdleLogLine(input: IdleLogInput): string {
  const { facts, evaluation, decision } = input;
  return [
    `[idle-check] ${iso(input.nowMs)}`,
    `ONLINE=${facts.onlineSockets}`,
    `OPEN_SOCKETS=${facts.openSockets}`,
    `SSH=${facts.sshSessions}`,
    `LOAD1=${facts.load1}`,
    `BUSY_CONTAINERS=${facts.busyContainers}`,
    `LAST_ACTIVITY=${iso(facts.lastActivityAtMs)}`,
    `ACTIVITY_AGE=${seconds(evaluation.activityAgeMs)}s`,
    `IDLE_FOR=${seconds(input.idleForMs)}s`,
    `THRESHOLD=${seconds(facts.idleThresholdMs)}s`,
    `VERDICT=${evaluation.verdict}`,
    `SHUTDOWN=${decision.shutdown ? 'yes' : 'no'}`,
    `REASON="${decision.reason}"`,
  ].join(' ');
}

export interface IdleWatchResult {
  facts: IdleSignalFacts;
  evaluation: IdleSignalEvaluation;
  idleForMs: number;
  decision: IdleDecision;
  logLine: string;
}

export interface IdleWatcher {
  /**
   * Bewertet einen Abruf und führt die Idle-Dauer über Abrufe hinweg mit. `caller` ist der fragende
   * Knoten: Seine Host-Fakten (Sockets, SSH, Load, Container) verlängern nur seine eigene Uhr.
   */
  evaluate(facts: IdleSignalFacts, caller?: string): IdleWatchResult;
  idleSinceMs(): number | null;
  reset(): void;
  lastResult(): IdleWatchResult | null;
}

/** Zwei aufeinanderfolgende Prüfungen des Timers (alle 5 min, live bis 5,5 min) gelten als anhaltende Last. */
const SUSTAINED_LOAD_MS = 7 * 60_000;

/**
 * Laufzeit: hält NUR `idleSince` — die Idle-Dauer ergibt sich aus Zeitstempeln,
 * nicht aus einem Zählerfile. Deshalb braucht der Timer auf dem Knoten keinen
 * Zustand mehr zu führen (ein Ort weniger, der driften kann) und ein Neustart der
 * App setzt die Uhr sauber zurück.
 */
export function createIdleWatcher(options: { now?: () => number } = {}): IdleWatcher {
  const readNow = options.now ?? (() => Date.now());
  let idleSince: number | null = null;
  // Arbeit in der App (Clients, Jobs) hält alle Knoten wach. Host-Last nur den Knoten, der sie meldet:
  // sfu-1, media-1 und edge-1 fragen ebenfalls app-1 und setzten sonst deren Uhr zurück (Live-Test 2026-12-28).
  let appBusyAtMs = 0;
  const hostBusyAtMs = new Map<string, number>();
  const hostLoadSeenAtMs = new Map<string, number>();
  let last: IdleWatchResult | null = null;

  return {
    evaluate(facts, caller = 'local') {
      const now = Number.isFinite(facts.nowMs) ? facts.nowMs : readNow();
      const normalized: IdleSignalFacts = { ...facts, nowMs: now };
      const evaluation = evaluateIdleSignal(normalized);
      if (evaluation.idle) {
        // The 30-minute idle threshold already elapsed since the LAST real
        // request/start. Never start a second 30-minute timer here. However,
        // protect GPU jobs, SSH, active sockets and workload: their most recent
        // observed busy time is also part of the idle boundary.
        idleSince = Math.max(
          normalized.lastActivityAtMs ?? normalized.startedAtMs,
          appBusyAtMs,
          hostBusyAtMs.get(caller) ?? 0,
        );
      } else {
        idleSince = null;
        // A recent request is already represented by lastActivityAtMs;
        // counting it as newly busy on every poll would delay shutdown to ~60m.
        if (evaluation.verdict === 'active') {
          if ((normalized.activeJobs ?? 0) > 0 || normalized.onlineSockets > 0) appBusyAtMs = now;
          if (normalized.sshSessions > 0) hostBusyAtMs.set(caller, now);
          // Eine einzelne Messung (ein Container kurz über 5 % CPU) verhindert nur diese Abschaltung. Die
          // vollen 30 Minuten danach gibt es erst, wenn auch die Prüfung davor Last sah (Live-Test 2026-12-28).
          if (normalized.openSockets > 0 || normalized.load1 >= 1 || normalized.busyContainers > 0) {
            if (now - (hostLoadSeenAtMs.get(caller) ?? -Infinity) <= SUSTAINED_LOAD_MS) hostBusyAtMs.set(caller, now);
            hostLoadSeenAtMs.set(caller, now);
          }
        }
      }
      const idleForMs = evaluation.idle && idleSince !== null ? Math.max(0, now - idleSince) : 0;
      const decision = decideIdleShutdown({ evaluation, idleForMs, idleThresholdMs: normalized.idleThresholdMs });
      last = {
        facts: normalized,
        evaluation,
        idleForMs,
        decision,
        logLine: formatIdleLogLine({ nowMs: now, facts: normalized, evaluation, idleForMs, decision }),
      };
      return last;
    },
    idleSinceMs: () => idleSince,
    reset() { idleSince = null; appBusyAtMs = 0; hostBusyAtMs.clear(); hostLoadSeenAtMs.clear(); last = null; },
    lastResult: () => last,
  };
}

/**
 * Schwelle auflösen: explizite Angabe des Timers (`IDLE_MINUTES`) schlägt den
 * Env-Default der App. Zwei Orte für dieselbe Zahl waren bereits ein Audit-Befund
 * (docs/audit-infra-hetzner.md, M10) — deshalb EINE Auflösungsfunktion.
 */
export function resolveIdleThresholdMs(
  overrideSeconds: unknown,
  envMinutes: unknown = process.env.IDLE_SHUTDOWN_MINUTES,
): number {
  // DA-2026-10-17-004: Die Client-Schwelle wird auch hier hart begrenzt – zweite
  // Barriere für Aufrufer, die `req.query` direkt durchreichen (die Route nutzt
  // bereits `parseIdleHostFacts`). Ungültige/zu kleine Werte fallen auf den
  // Env-Default zurück, statt den Knoten sofort abschaltbar zu machen.
  // Die Env selbst bleibt unbegrenzt: sie ist betreiberkontrolliert, und die
  // systemd-Unit erlaubt dort bewusst Bruchteile von Minuten (0.05 = 3 s) für
  // Trockenläufe.
  const override = clampIdleThresholdSeconds(overrideSeconds);
  if (override !== null) return Math.round(override * 1000);
  const minutes = Number(envMinutes);
  const effective = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_IDLE_SHUTDOWN_MINUTES;
  return Math.round(effective * 60 * 1000);
}

export interface IdleHostFacts {
  openSockets: number;
  sshSessions: number;
  load1: number;
  busyContainers: number;
  thresholdSeconds: number | null;
}

/**
 * Harte Grenzen für die vom Client übernommene Schwelle (`thresholdSec`).
 *
 * DA-2026-10-17-004: Die Schwelle kam bisher ungeprüft aus dem Query-String und
 * überschrieb damit die serverseitig konfigurierte `IDLE_SHUTDOWN_MINUTES`. Ein
 * authentifizierter Client (kompromittierter/falsch konfigurierter Timer oder
 * Halter des Scrape-/Studio-Tokens) konnte den Knoten mit `thresholdSec=1`
 * innerhalb von Sekunden abschalten – die Entscheidung „keine Nutzung“ hing
 * dann an einer Schwelle, die der Aufrufer selbst gewählt hatte.
 *
 * Deshalb: Werte außerhalb [60 s, 86400 s] werden verworfen (→ `null`, die
 * Entscheidung fällt auf den Server-Default zurück). 60 s ist die kleinste
 * Schwelle, die noch einen Idle-Zyklus des Timers abbildet; 86400 s (24 h)
 * verhindert, dass ein absurd großer Wert den Shutdown faktisch abschaltet und
 * damit die Kostenbremse aushebelt. Trockenläufe unter 60 s laufen bewusst nur
 * noch über die Server-Env (`IDLE_SHUTDOWN_MINUTES`, Bruchteile erlaubt), nicht
 * über den Query-String.
 */
export const IDLE_THRESHOLD_MIN_SECONDS = 60;
export const IDLE_THRESHOLD_MAX_SECONDS = 86_400;

/** Begrenzt eine Client-Schwelle hart; ungültig/außerhalb → null (Default). */
export function clampIdleThresholdSeconds(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n < IDLE_THRESHOLD_MIN_SECONDS || n > IDLE_THRESHOLD_MAX_SECONDS) return null;
  return n;
}

const nonNegativeNumber = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * Host-Fakten aus den Query-Parametern des Timers. Bewusst tolerant (der Timer
 * läuft auf fremden Knoten mit anderen Tools): unlesbare Werte werden zu 0 —
 * aber NIE stillschweigend zu "aktiv", die Entscheidung selbst bleibt sichtbar.
 *
 * DA-2026-10-17-004: `thresholdSec` ist die EINZIGE Eingangsgröße, die die
 * Shutdown-Frist verkürzen kann – sie wird deshalb hart auf
 * [60 s, 86400 s] begrenzt (siehe `clampIdleThresholdSeconds`). Alles andere
 * (0, negativ, NaN, > 24 h) ergibt `null`; die Route fällt dann auf den
 * serverseitigen Default zurück.
 */
export function parseIdleHostFacts(query: Record<string, unknown> = {}): IdleHostFacts {
  return {
    openSockets: nonNegativeNumber(query.openSockets),
    sshSessions: nonNegativeNumber(query.sshSessions),
    load1: nonNegativeNumber(query.load1),
    busyContainers: nonNegativeNumber(query.busyContainers),
    thresholdSeconds: clampIdleThresholdSeconds(query.thresholdSec),
  };
}

/** Verdichtete Sicht für die Antwort (JSON) — dieselben Zahlen wie im Log. */
export function summarizeIdleResult(result: IdleWatchResult, extra: { onlineSockets: number; socketEvaluation?: SocketLivenessEvaluation | null }): Record<string, unknown> {
  const { facts, evaluation, decision } = result;
  return {
    ts: new Date(facts.nowMs).toISOString(),
    verdict: evaluation.verdict,
    idle: evaluation.idle,
    shutdown: decision.shutdown,
    reason: decision.reason,
    reasons: evaluation.reasons,
    online: extra.onlineSockets,
    openSockets: facts.openSockets,
    sshSessions: facts.sshSessions,
    load1: facts.load1,
    busyContainers: facts.busyContainers,
    lastActivityAt: facts.lastActivityAtMs === null ? null : new Date(facts.lastActivityAtMs).toISOString(),
    activityAgeSec: seconds(evaluation.activityAgeMs),
    idleForSec: seconds(result.idleForMs),
    idleThresholdSec: seconds(facts.idleThresholdMs),
    socketGhosts: extra.socketEvaluation?.ghosts.length ?? 0,
    logLine: result.logLine,
  };
}
