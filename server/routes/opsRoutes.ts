import { isPrivateMode } from '../legalPages';
import { getCloudStatus, getR2Counters } from "../r2Health";
/**
 * audioMONASTRY · Betriebs-/Telemetrie-Routen (ARCH-P2-002, Extraktion aus server.ts)
 * ================================================================================
 *   GET  /api/health       → Liveness/Readiness (keine Secrets)
 *   GET  /api/metrics      → Prometheus- und JSON-Metriken
 *   GET  /api/online       → Anzahl aktiver Socket-Verbindungen
 *   GET  /api/idle-signal  → Idle-/Shutdown-Signal fuer den Hetzner-Timer (F9)
 *   GET  /api/audit        → Audit-Log (Rollenwechsel, Lock-Events, RBAC-Denials)
 *   POST /api/telemetry    → Client-Telemetrie (Xruns, Latenz, Events)
 *   POST /api/alerts       → Alert-Webhook (strukturierte Warnungen)
 *
 * Zwei Zaehler bleiben in server.ts, weil Socket- bzw. Stem-Lebenszyklus sie dort
 * schreiben; sie werden als Getter gereicht (nicht als Wertkopie, sonst wuerde die
 * Anzeige einfrieren): getActiveSocketConnections, getStemActiveJobs. metrics und
 * serverAuditLog sind Objekt/Array und werden als Referenz geteilt.
 *
 * Der Code wurde 1:1 verschoben; die Einrueckung ist die einzige Aenderung.
 *
 * --- F8 (online) -----------------------------------------------------------------
 * `getActiveSocketConnections` liefert jetzt die Anzahl der im Socket.io-Registry
 * WIRKLICH verbundenen Sockets (server/socketLiveness.ts). Der fruehere
 * freistehende Zaehler meldete nach abgebrochenen Verbindungen 3 Clients bei 1
 * echten (FIXPLAN F8); ein abgeleiteter Messwert kann strukturell nicht driften.
 *
 * --- F9 (idle-signal) ------------------------------------------------------------
 * Der Timer auf dem Knoten fragte bisher `/api/online` auf Port 80 (Caddy) ab —
 * Klartext-http bekommt dort 308, ohne Token 401; beides endete in der 0 des
 * awk-END-Blocks. Das Signal war deshalb strukturell immer 0. Der neue Endpunkt
 * liefert EINE Entscheidung aus echten Zahlen (aktive Sockets, letzter
 * erfolgreicher App-Request, Host-Fakten des Timers) plus den fertigen Log-Text;
 * die Regeln stehen rein und testbar in server/idleSignal.ts.
 */
import { aiOrchestrator } from '../../src/core/ai/orchestrator/aiOrchestrator';
import { podQueueStatus } from '../../src/core/ai/orchestrator/podJobQueue';
import { podUsageMetricLines } from '../../src/core/ai/orchestrator/podUsage';
import { formatLatencyHistogram } from '../../src/core/observability/latencyHistogram';
import {
  createIdleWatcher,
  parseIdleHostFacts,
  resolveIdleThresholdMs,
  summarizeIdleResult,
  type IdleWatcher,
} from '../idleSignal.ts';
import type { SocketLivenessEvaluation } from '../socketLiveness.ts';
import { readBuildInfo } from '../buildInfo';
import { isKillSwitchActive } from '../killSwitch';
import { alertTargetNames, alertTargetsFromEnv, forwardAlertTexts } from '../alertForward';
// OPS-P2-002: Ruhe-Modus fuer Alarmzustellung (22-07 Uhr, kritische ausgenommen).
import {
  createHeldBuffer,
  planDelivery,
  quietHoursFromEnv,
  summarizeHeld,
} from '../quietHours';
import {
  AlertsWebhookSchema,
  TelemetryPayloadSchema,
} from "../../shared/schemas";
import { getCspReportStats } from './securityRoutes.ts';
import express from 'express';
import type { Express } from 'express';

/** Zaehler, die server.ts besitzt; hier werden sie gelesen und fortgeschrieben. */
interface OpsMetrics {
  requests: number;
  errors: number;
  latencyMsSum: number;
  /** PROD-P1-004: Histogramm fuer das Latenz-SLO (p95). */
  latencyHistogram?: { snapshot: () => { buckets: number[]; count: number; sumSeconds: number } };
  aiRequests: number;
  aiFailures: number;
  /** AI-P2-006: Drop-Cache-Treffer/Misser (spart Modellaufrufe). */
  aiCacheHits: number;
  aiCacheMisses: number;
  stemRequests: number;
  stemFailures: number;
  telemetryEvents: number;
  startedAt: number;
  lastRequestId: string;
  telemetryByType: Record<string, number>;
  telemetryBySource: Record<string, number>;
  telemetryXruns: number;
  telemetryXrunsBySource: Record<string, number>;
}

/** Ein Eintrag des serverseitigen Audit-Logs (P4-2). */
interface AuditLogEntry {
  ts: string;
  userId: string;
  role: string;
  action: string;
  target?: string;
  ok: boolean;
}
/** Von server.ts gereichte Abhaengigkeiten (siehe Modul-Kommentar). */
export interface OpsDeps {
  getSfuHealth?: () => { enabled: boolean; ready: boolean; scope: string } | null;
  STEM_MAX_JOBS: number;
  getActiveSocketConnections: () => number;
  getStemActiveJobs: () => number;
  metrics: OpsMetrics;
  serverAuditLog: AuditLogEntry[];
  /**
   * F9: Zeitpunkt des letzten ERFOLGREICHEN App-Requests (ms epoch) — die dritte
   * Saeule des Idle-Signals neben den Sockets. `null` = seit Prozessstart keiner.
   * Monitoring-Pfade (health/metrics/online/audit) zaehlen bewusst NICHT
   * (IDLE_MONITORING_PATHS in server/idleSignal.ts).
   */
  getLastAppActivityMs?: () => number | null;
  /** F8: Ergebnis des letzten Socket-Sweeps (Geister-Diagnose im Idle-Signal). */
  getSocketLiveness?: () => SocketLivenessEvaluation | null;
  /**
   * DA-2026-10-17-005: Betreiber-Pfad (Master-Studio-Token/Scrape-Token) statt
   * einer beliebigen Nutzer-Session. Das Audit-Log enthaelt userId/role/action
   * aller Nutzer — es darf nicht fuer jeden angemeldeten Gast lesbar sein.
   */
  isOperatorRequest?: (req: { headers?: Record<string, unknown>; cookies?: Record<string, unknown> }) => boolean;
}
/**
 * UI-2026-11-06-003: nur endliche Zähler sind Samples. Ein Nicht-Zahlen-Wert in
 * einer Label-Map (Altlast, fremder Schreiber) darf weder im Prometheus-Export
 * als Sample-Wert erscheinen (ungültiges Textformat, Scrape bricht ab) noch als
 * `null` im JSON landen.
 */
function finiteCounters(map: Record<string, number> | undefined): Array<[string, number]> {
  return Object.entries(map ?? {}).filter(
    (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
  );
}


export function registerOpsRoutes(app: Express, deps: OpsDeps): void {
  const {
    STEM_MAX_JOBS,
    getActiveSocketConnections,
    getStemActiveJobs,
    metrics,
    serverAuditLog,
    getLastAppActivityMs,
    getSocketLiveness,
    isOperatorRequest,
  } = deps;
  // F9: Der Idle-Watcher lebt mit der Route (eine Instanz je Prozess). Er haelt
  // NUR den Zeitpunkt, seit dem keine Nutzung mehr messbar ist — bewusst kein
  // Zaehlerfile auf dem Knoten (ein Ort weniger, der driften kann).
  const idleWatcher: IdleWatcher = createIdleWatcher();
  // OPS-P2-002: Puffer fuer Alarme, die waehrend der Ruhezeit (22-07) anfallen.
  // Eine Instanz je Prozess, begrenzt (QUIET_HOURS_BUFFER_MAX), mit Zaehler statt
  // stillem Verwerfen. Siehe server/quietHours.ts fuer Grenzen und Begruendung.
  const heldAlerts = createHeldBuffer();
  // --- Health check ---
  // PROD-P0-003: zusaetzlich die Build-Version (kein Secret, additiv). Damit ist
  // nach einem Deploy/Rollback von aussen pruefbar, WELCHE Version laeuft.
  // PROD-P1-F4: zusaetzlich Commit (kurzer SHA) und Build-Zeit. Die Version
  // allein aendert sich nicht mit jedem Commit - erst der Commit macht die
  // Commit-Paritaet zwischen Flotte und Repo belegbar (Staleness-Gate in
  // deploy.sh und scripts/hetzner/fleet-preflight.sh). Die Felder bleiben
  // additiv und secretfrei; ohne Build-Arg steht dort `dev`/`unknown`.
  app.get('/api/health', (_req, res) => {
    // RC1-003: Der Wartungszustand gehoert in die Liveness-Antwort. Sonst sieht
    // ein Alarm im Kill-Switch-Fall nur "Host tot" und kann "absichtlich
    // angehalten" nicht von "abgestuerzt" unterscheiden.
    res.json({ status: isKillSwitchActive() ? 'maintenance' : 'ok', ...readBuildInfo(), killSwitch: isKillSwitchActive(), sfu: deps.getSfuHealth?.() ?? null, privateMode: isPrivateMode(process.env) });
  });

  // --- DCT-108: Metriken (keine Samples, keine Secrets, keine Keys) ---
  // JSON bleibt der Default (bestehende Consumer). Prometheus/Grafana nutzen
  // `?format=prometheus` oder `Accept: text/plain` (Text-Exposition-Format 0.0.4).
  app.get('/api/metrics', (req, res) => {
    const wantsProm = req.query.format === 'prometheus'
      || String(req.headers.accept || '').includes('text/plain');
    if (wantsProm) {
      const uptime = Math.round((Date.now() - metrics.startedAt) / 1000);
      const avgLatencyMs = metrics.requests ? Math.round(metrics.latencyMsSum / metrics.requests) : 0;
      // FIX F2: Cloud-/R2-Zustand als Metrikquelle (Prozess-Singleton).
      const cloud = getCloudStatus();
      const r2Counters = getR2Counters();
      // Prometheus-Label-Escaping (vor der Nutzung definiert – TDZ).
      const escProm = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const lines = [
        '# HELP audiomonastry_uptime_seconds Prozess-Uptime in Sekunden.',
        '# TYPE audiomonastry_uptime_seconds gauge',
        `audiomonastry_uptime_seconds ${uptime}`,
        '# HELP audiomonastry_http_requests_total Anzahl HTTP-Requests (kumulativ).',
        '# TYPE audiomonastry_http_requests_total counter',
        `audiomonastry_http_requests_total ${metrics.requests}`,
        '# HELP audiomonastry_http_errors_total Anzahl HTTP-Fehler >= 400 (kumulativ).',
        '# TYPE audiomonastry_http_errors_total counter',
        `audiomonastry_http_errors_total ${metrics.errors}`,
        '# HELP audiomonastry_http_avg_latency_ms Durchschnittliche Request-Latenz in ms.',
        '# TYPE audiomonastry_http_avg_latency_ms gauge',
        `audiomonastry_http_avg_latency_ms ${avgLatencyMs}`,
        // PROD-P1-004: p95/p99 brauchen ein Histogramm (Latenz-SLO).
        ...(metrics.latencyHistogram ? formatLatencyHistogram(metrics.latencyHistogram.snapshot()) : []),
        '# HELP audiomonastry_ai_requests_total Anzahl KI-Proxy-Requests (kumulativ).',
        '# TYPE audiomonastry_ai_requests_total counter',
        `audiomonastry_ai_requests_total ${metrics.aiRequests}`,
        // AI-P2-006: Drop-Cache - Trefferquote zeigt, wie viele Modellaufrufe
        // (und damit GPU-Wakes) der Cache schon gespart hat.
        '# HELP audiomonastry_ai_drop_cache_hits_total Drop-Generierungen aus dem Cache (kumulativ).',
        '# TYPE audiomonastry_ai_drop_cache_hits_total counter',
        `audiomonastry_ai_drop_cache_hits_total ${metrics.aiCacheHits}`,
        '# HELP audiomonastry_ai_drop_cache_misses_total Drop-Generierungen ohne Cache-Treffer (kumulativ).',
        '# TYPE audiomonastry_ai_drop_cache_misses_total counter',
        `audiomonastry_ai_drop_cache_misses_total ${metrics.aiCacheMisses}`,
        '# HELP audiomonastry_ai_failures_total Anzahl KI-Proxy-Fehler (kumulativ).',
        '# TYPE audiomonastry_ai_failures_total counter',
        `audiomonastry_ai_failures_total ${metrics.aiFailures}`,
        '# HELP audiomonastry_stem_requests_total Anzahl Stem-Separation-Requests (kumulativ).',
        '# TYPE audiomonastry_stem_requests_total counter',
        `audiomonastry_stem_requests_total ${metrics.stemRequests}`,
        '# HELP audiomonastry_stem_failures_total Anzahl Stem-Separation-Fehler (kumulativ).',
        '# TYPE audiomonastry_stem_failures_total counter',
        `audiomonastry_stem_failures_total ${metrics.stemFailures}`,
        '# HELP audiomonastry_stem_jobs_active Aktive Stem-Jobs.',
        '# TYPE audiomonastry_stem_jobs_active gauge',
        `audiomonastry_stem_jobs_active ${getStemActiveJobs()}`,
        '# HELP audiomonastry_stem_jobs_max Maximale parallele Stem-Jobs.',
        '# TYPE audiomonastry_stem_jobs_max gauge',
        `audiomonastry_stem_jobs_max ${STEM_MAX_JOBS}`,
        '# HELP audiomonastry_telemetry_events_total Client-Telemetrie-Events (kumulativ).',
        '# TYPE audiomonastry_telemetry_events_total counter',
        `audiomonastry_telemetry_events_total ${metrics.telemetryEvents ?? 0}`,
        '# HELP audiomonastry_telemetry_xruns_total Xrun-/Dropout-Telemetrie-Events (kumulativ).',
        '# TYPE audiomonastry_telemetry_xruns_total counter',
        `audiomonastry_telemetry_xruns_total ${metrics.telemetryXruns ?? 0}`,
        '# HELP audiomonastry_ai_jobs_total Anzahl AI-Orchestrator-Jobs (kumulativ).',
        '# TYPE audiomonastry_ai_jobs_total counter',
        `audiomonastry_ai_jobs_total ${aiOrchestrator.jobs.list().length}`,
        // DA-2026-09-29-048 (F06): Die Kosten sind ein Zaehler, kein Gauge. Der
        // Wert waechst nur (kumulierte Schaetzung) und springt beim Prozess-
        // Neustart auf 0 zurueck - genau das Counter-Verhalten, das Prometheus
        // mit increase()/rate() korrekt behandelt. Vorher stand hier `gauge`,
        // waehrend Dashboard und Alarmregel bereits increase() darauf rechneten
        // (zwei Auslegungen derselben Zahl).
        '# HELP audiomonastry_ai_cost_usd Geschätzte AI-Kosten (USD, kumuliert).',
        '# TYPE audiomonastry_ai_cost_usd counter',
        `audiomonastry_ai_cost_usd ${aiOrchestrator.costs.summary().totalUsd ?? 0}`,
        // FIX F2: R2-/Cloud-Zustand als Betriebszustand (der Live-Befund war ein
        // Signaturfehler, der nur im Log stand). `ok` ist die einzige Zahl, die
        // eine Alarmregel braucht; die Details stehen im JSON-Zweig.
        '# HELP audiomonastry_cloud_r2_ok R2-Schreibprobe erfolgreich (1) oder nicht (0).',
        '# TYPE audiomonastry_cloud_r2_ok gauge',
        `audiomonastry_cloud_r2_ok ${cloud.r2.ok && cloud.r2.state === 'ok' ? 1 : 0}`,
        '# HELP audiomonastry_cloud_r2_checked_timestamp_seconds Zeitpunkt der letzten R2-Probe (Unix).',
        '# TYPE audiomonastry_cloud_r2_checked_timestamp_seconds gauge',
        `audiomonastry_cloud_r2_checked_timestamp_seconds ${cloud.r2.checkedAt ? Math.round(cloud.r2.checkedAt / 1000) : 0}`,
        '# HELP audiomonastry_cloud_r2_probe_duration_ms Dauer der letzten R2-Schreibprobe in ms.',
        '# TYPE audiomonastry_cloud_r2_probe_duration_ms gauge',
        `audiomonastry_cloud_r2_probe_duration_ms ${cloud.r2.durationMs ?? 0}`,
        '# HELP audiomonastry_cloud_r2_probes_total Anzahl R2-Schreibproben (kumulativ).',
        '# TYPE audiomonastry_cloud_r2_probes_total counter',
        `audiomonastry_cloud_r2_probes_total ${r2Counters.probes}`,
        '# HELP audiomonastry_cloud_r2_probe_failures_total Fehlgeschlagene R2-Schreibproben (kumulativ).',
        '# TYPE audiomonastry_cloud_r2_probe_failures_total counter',
        `audiomonastry_cloud_r2_probe_failures_total ${r2Counters.failures}`,
        '# HELP audiomonastry_cloud_r2_state R2-Zustand als Info-Metrik (Wert 1 = aktiver Zustand).',
        '# TYPE audiomonastry_cloud_r2_state gauge',
        `audiomonastry_cloud_r2_state{state="${escProm(cloud.r2.state)}",problem="${escProm(cloud.r2.problem ?? 'none')}"} 1`,
        '# HELP audiomonastry_cloud_r2_write_failures_total Fehlgeschlagene R2-Schreibvorgaenge je Pfad (kumulativ).',
        '# TYPE audiomonastry_cloud_r2_write_failures_total counter',
        ...(['autosave', 'upload'] as const).map((path) =>
          `audiomonastry_cloud_r2_write_failures_total{path="${path}"} ${cloud.writes[path].failures}`),
      ];
      // F7: Meldeweg der CSP als Betriebszustand. Ohne diese Zaehler waere die
      // Frage „auf enforce umstellen?" weiter nur per Loggrep zu beantworten;
      // `outcome` trennt echte Verstoesse von unbrauchbaren/zu grossen/gedrosselten
      // Meldungen, `directive`/`target` zeigen das Artefakt-Profil (z. B.
      // `img-src` + `data` fuer Favicons, `style-src` + `inline`).
      const csp = getCspReportStats();
      lines.push(
        '# HELP audiomonastry_csp_mode_report_only Laufender CSP-Modus (1 = report-only, 0 = enforce).',
        '# TYPE audiomonastry_csp_mode_report_only gauge',
        `audiomonastry_csp_mode_report_only ${csp.mode === 'report-only' ? 1 : 0}`,
        '# HELP audiomonastry_csp_reports_total POSTs am CSP-Meldeendpunkt je Ausgang (kumulativ).',
        '# TYPE audiomonastry_csp_reports_total counter',
        `audiomonastry_csp_reports_total{outcome="usable"} ${csp.violations}`,
        `audiomonastry_csp_reports_total{outcome="unusable"} ${csp.unusable}`,
        `audiomonastry_csp_reports_total{outcome="oversized"} ${csp.oversized}`,
        `audiomonastry_csp_reports_total{outcome="throttled"} ${csp.throttled}`,
        `audiomonastry_csp_reports_total{outcome="requests"} ${csp.received}`,
      );
      // DA-2026-10-17-003: HELP/TYPE genau EINMAL pro Serie ausgeben. Vorher
      // stand das Paar INNERHALB der Schleife - bei n Direktiven entstanden n
      // HELP/TYPE-Zeilen fuer denselben Metriknamen, und der Prometheus-Parser
      // bricht die gesamte Antwort ab ("second HELP line").
      if (Object.keys(csp.byDirective).length > 0) {
        lines.push(
          '# HELP audiomonastry_csp_violations_by_directive_total Erkannte CSP-Verstoesse je Direktive (kumulativ).',
          '# TYPE audiomonastry_csp_violations_by_directive_total counter',
        );
        for (const [directive, count] of Object.entries(csp.byDirective)) {
          lines.push(
            `audiomonastry_csp_violations_by_directive_total{directive="${escProm(directive)}"} ${count}`,
          );
        }
      }
      if (Object.keys(csp.byTarget).length > 0) {
        lines.push(
          '# HELP audiomonastry_csp_violations_by_target_total CSP-Verstoesse je blockiertem Ziel (Host oder CSP-Sonderwert).',
          '# TYPE audiomonastry_csp_violations_by_target_total counter',
        );
        for (const [target, count] of Object.entries(csp.byTarget)) {
          lines.push(
            `audiomonastry_csp_violations_by_target_total{target="${escProm(target)}"} ${count}`,
          );
        }
      }
      // P2 Live-Telemetrie-Dashboard: Breakdown nach type/source für Grafana-Panels.
      // UI-2026-11-06-003: (a) Steuerzeichen im Label würden die Zeile zerlegen –
      // das Textformat kennt nur `\\`, `\"` und `\n` als Escape, ein roher
      // Zeilenumbruch ist ein Formatfehler. (b) Ein Nicht-Zahlen-Zähler (Altlast
      // aus der Prototype-Lücke) ist kein Sample: er wird übersprungen, statt den
      // ganzen Scrape ungültig zu machen.
      const esc = (s: string) => String(s)
        .replace(/[\u0000-\u001f\u007f]/g, '_')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');
      // DA-2026-10-17-003: auch hier HELP/TYPE einmal vor der Serie.
      const typeCounters = finiteCounters(metrics.telemetryByType);
      if (typeCounters.length > 0) {
        lines.push(
          '# HELP audiomonastry_telemetry_events_by_type_total Client-Telemetrie-Events nach Typ.',
          '# TYPE audiomonastry_telemetry_events_by_type_total counter',
        );
        for (const [type, count] of typeCounters) {
          lines.push(
            `audiomonastry_telemetry_events_by_type_total{type="${esc(type)}"} ${count}`,
          );
        }
      }
      const sourceCounters = finiteCounters(metrics.telemetryBySource);
      if (sourceCounters.length > 0) {
        lines.push(
          '# HELP audiomonastry_telemetry_events_by_source_total Client-Telemetrie-Events nach Quelle.',
          '# TYPE audiomonastry_telemetry_events_by_source_total counter',
        );
        for (const [source, count] of sourceCounters) {
          lines.push(
            `audiomonastry_telemetry_events_by_source_total{source="${esc(source)}"} ${count}`,
          );
        }
      }
      const xrunCounters = finiteCounters(metrics.telemetryXrunsBySource);
      if (xrunCounters.length > 0) {
        lines.push(
          '# HELP audiomonastry_telemetry_xruns_by_source_total Xrun-/Dropout-Events nach Quelle.',
          '# TYPE audiomonastry_telemetry_xruns_by_source_total counter',
        );
        for (const [source, count] of xrunCounters) {
          lines.push(
            `audiomonastry_telemetry_xruns_by_source_total{source="${esc(source)}"} ${count}`,
          );
        }
      }
      lines.push(...podUsageMetricLines());
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.send(lines.join('\n') + '\n');
      return;
    }
    res.json({
      uptimeSec: Math.round((Date.now() - metrics.startedAt) / 1000),
      requests: metrics.requests,
      errors: metrics.errors,
      avgLatencyMs: metrics.requests ? Math.round(metrics.latencyMsSum / metrics.requests) : 0,
      ai: {
        requests: metrics.aiRequests,
        failures: metrics.aiFailures,
        cache: { hits: metrics.aiCacheHits, misses: metrics.aiCacheMisses },
        jobs: aiOrchestrator.jobs.list().length,
        costUsd: aiOrchestrator.costs.summary().totalUsd ?? 0,
      },
      stem: { requests: metrics.stemRequests, failures: metrics.stemFailures, active: getStemActiveJobs(), max: STEM_MAX_JOBS },
      // FIX F2: Cloud-Speicher als Betriebszustand. `cloud.r2` nennt Zustand,
      // Ursache, Probeobjekt und Herkunft der Zugangsdaten; `cloud.writes` die
      // letzten Schreibfehler je Pfad (Autosave/Upload). Secret-Werte erscheinen
      // hier nie – nur Variablennamen und Fingerabdrücke.
      cloud: getCloudStatus(),
      telemetryEvents: metrics.telemetryEvents ?? 0,
      telemetryByType: Object.fromEntries(finiteCounters(metrics.telemetryByType)),
      telemetryBySource: Object.fromEntries(finiteCounters(metrics.telemetryBySource)),
      telemetryXruns: metrics.telemetryXruns ?? 0,
      telemetryXrunsBySource: Object.fromEntries(finiteCounters(metrics.telemetryXrunsBySource)),
      // F7: CSP-Meldeweg (Modus + Zaehler je Direktive/Ziel). Die letzten
      // Einzelmeldungen stehen unter GET /api/security/csp-reports.
      csp: (() => {
        const { recent: _recent, ...rest } = getCspReportStats();
        return rest;
      })(),
      lastRequestId: metrics.lastRequestId,
    });
  });

  // --- Aktive User (Socket.io-Verbindungen) für Idle-Auto-Shutdown ------------
  // F8-Fix: `online` ist die Anzahl der im Socket.io-Registry wirklich
  // verbundenen Sockets (abgeleitet, nicht gezaehlt) — Geister aus abgebrochenen
  // Verbindungen koennen den Wert nicht mehr nach oben ziehen. `ghosts`/`idle`
  // sind der letzte Sweep-Stand (Diagnose, additiv; keine Secrets).
  app.get('/api/online', (_req, res) => {
    const liveness = getSocketLiveness?.() ?? null;
    res.json({
      online: Math.max(0, getActiveSocketConnections()),
      ghosts: liveness?.ghosts.length ?? 0,
      idleSockets: liveness?.idle.length ?? 0,
      unattachedSockets: liveness?.unattached.length ?? 0,
    });
  });

  // --- F9: Idle-/Shutdown-Signal fuer den Hetzner-Timer ------------------------
  // Der Timer auf dem Knoten liefert seine Host-Fakten als Query-Parameter
  // (offene TCP-Verbindungen, SSH-Sitzungen, Load, beschaeftigte Container) und
  // optional seine Schwelle (`thresholdSec` aus IDLE_MINUTES); die App liefert
  // ihre eigenen Fakten (aktive Sockets, letzter erfolgreicher App-Request).
  // Die Antwort enthaelt die ENTSCHEIDUNG plus `logLine` — der Timer schreibt
  // damit ECHTE Zahlen und Zeitstempel ins Log statt eines strukturellen `ONLINE=0`.
  // Auth: Scrape-Token (Maschinen-Client, siehe server.ts) oder Studio-Token.
  app.get('/api/idle-signal', (req, res) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const host = parseIdleHostFacts(query);
    const startedAtMs = Number(metrics.startedAt ?? Date.now());
    const lastActivityAtMs = getLastAppActivityMs?.() ?? null;
    const result = idleWatcher.evaluate({
      nowMs: Date.now(),
      onlineSockets: Math.max(0, getActiveSocketConnections()),
      openSockets: host.openSockets,
      sshSessions: host.sshSessions,
      load1: host.load1,
      busyContainers: host.busyContainers,
      activeJobs: getStemActiveJobs() + podQueueStatus().reduce((sum,queue)=>sum+queue.running.length+queue.waiting.length,0),
      lastActivityAtMs,
      startedAtMs,
      idleThresholdMs: resolveIdleThresholdMs(host.thresholdSeconds),
      signalOk: true,
    }, req.ip);
    res.setHeader('Cache-Control', 'no-store');
    // Maschinenlesbar fuer den Timer (dieselben Werte wie im Text/JSON):
    res.setHeader('X-Idle-Verdict', result.evaluation.verdict);
    res.setHeader('X-Idle-Shutdown', result.decision.shutdown ? 'yes' : 'no');
    // `format=text` = genau die Log-Zeile. Der Shell-Timer braucht damit keinen
    // JSON-Parser auf dem Knoten (jq ist dort nicht garantiert) und schreibt
    // trotzdem die Zahlen der App ins Log — eine Quelle, kein Nachbau.
    const wantsText = String(query.format ?? '').toLowerCase() === 'text'
      || String(req.headers.accept ?? '').includes('text/plain');
    if (wantsText) {
      res.type('text/plain; charset=utf-8').send(`${result.logLine}\n`);
      return;
    }
    res.json({
      status: 'ok',
      ...summarizeIdleResult(result, {
        onlineSockets: Math.max(0, getActiveSocketConnections()),
        socketEvaluation: getSocketLiveness?.() ?? null,
      }),
    });
  });

  // --- P4-2: Server-Audit-Log (Rollenzuweisung, Plugin-State, RBAC-Denials) ----
  // DA-2026-10-17-005: Das Log nennt userId, role, action und target ALLER
  // Nutzer. Es ist damit kein Betriebs-Endpunkt fuer Gaeste, sondern eine
  // Betreiber-Auskunft: nur der Master-Studio-Token/Scrape-Token kommt durch,
  // eine normale (ggf. rollenlose) Nutzer-Session nicht. Fehlt der Waechter
  // (aeltere Einbindung), bleibt es beim alten Verhalten - kein stiller Ausfall.
  app.get('/api/audit', (req, res) => {
    if (isOperatorRequest && !isOperatorRequest(req as any)) {
      return res.status(403).json({ error: 'forbidden', code: 'AUDIT_OPERATOR_ONLY' });
    }
    res.json({ entries: serverAuditLog.slice(-500).reverse(), total: serverAuditLog.length });
  });

  // --- Live-Telemetrie: Client-Events/Fehler einsammeln (auto-logging) --------
  // POST /api/telemetry  body: { events: [{type, source, message, context?, ts?}] }
  // Der Server loggt jede Meldung als JSON-Line (Docker-Log-Rotation greift)
  // und zählt sie in den Prometheus-Metriken (audiomonastry_telemetry_events_total).
  //
  // DA-2026-10-17-006: Log-Bremse. Vorher schrieb JEDES Event synchron eine
  // JSON-Zeile - ein Client konnte mit 50 Events pro Request und vielen
  // Requests den Event-Loop mit I/O blockieren. Jetzt: hoechstens
  // TELEMETRY_LOG_PER_SEC Zeilen pro Sekunde, der Rest wird gezaehlt und beim
  // naechsten erlaubten Log als Sammelzeile gemeldet (kein Datenverlust in den
  // Metriken - nur im Klartext-Log gedeckelt).
  // DA-2026-10-17-007: Kardinalitaets-Deckel fuer type/source. Beide Werte
  // kommen vom Client und wurden unbegrenzt als Label in den Prometheus-Output
  // geschrieben (jede neue Zeichenkette = eine neue Serie). Jetzt hoechstens
  // TELEMETRY_MAX_LABELS verschiedene Werte je Achse, danach "other".
  const TELEMETRY_LOG_PER_SEC = 10;
  const TELEMETRY_MAX_LABELS = 50;
  let telemetryLogWindowMs = 0;
  let telemetryLogCount = 0;
  let telemetryLogSuppressed = 0;
  /**
   * UI-2026-11-06-003: Ein Label ist ein FREMDER Schlüssel. Selbst mit
   * Null-Prototyp-Maps (server.ts) bleiben Werte mit Prototype-Semantik Gift:
   * `constructor`/`toString`/`__proto__` sind keine Typnamen, und Steuerzeichen
   * (v. a. Zeilenumbrüche) machen aus einer Label-Zeile zwei — das bricht den
   * Prometheus-Scrape der GANZEN Instanz. Deshalb: gefährliche/unbrauchbare
   * Werte werden auf das sichere Label `other` abgebildet, nicht durchgereicht.
   */
  const UNSAFE_TELEMETRY_LABELS = new Set(['prototype']);
  const TELEMETRY_LABEL_MAX_LEN = 128;
  /**
   * Keine Steuerzeichen (v. a. kein Zeilenumbruch) im Label. Umlaute/UTF-8
   * bleiben erlaubt – das Textformat ist UTF-8, nur `"`, `\` und ein roher
   * Zeilenumbruch brechen eine Zeile (die ersten beiden werden escaped).
   */
  const TELEMETRY_LABEL_RE = /^[^\u0000-\u001f\u007f]+$/;
  const safeTelemetryLabel = (value: string): string | null => {
    const v = String(value).trim();
    if (!v || v.length > TELEMETRY_LABEL_MAX_LEN) return null;
    if (!TELEMETRY_LABEL_RE.test(v)) return null;
    if (UNSAFE_TELEMETRY_LABELS.has(v) || v.startsWith('__')) return null;
    // Alles, was Object.prototype erbt (constructor, toString, valueOf, ...).
    if (Object.prototype.hasOwnProperty.call(Object.prototype, v)) return null;
    return v;
  };
  const capLabel = (map: Record<string, number>, value: string): string => {
    const safe = safeTelemetryLabel(value);
    if (safe === null) return 'other';
    if (Object.prototype.hasOwnProperty.call(map, safe)) return safe;
    if (Object.keys(map).length < TELEMETRY_MAX_LABELS) return safe;
    return 'other';
  };
  /**
   * Zählt genau einmal hoch und NIE auf einem Nicht-Zahlen-Wert weiter: ein
   * bereits vergifteter Zähler (Alt-Zustand, fremder Schreiber) wird auf 1
   * zurückgesetzt statt `undefined + 1`/`"[native code]1" + 1` zu erben.
   */
  const bumpLabel = (map: Record<string, number>, key: string): void => {
    const prev = map[key];
    map[key] = (typeof prev === 'number' && Number.isFinite(prev) ? prev : 0) + 1;
  };

  app.post('/api/telemetry', express.json({ limit: '1mb' }), (req, res) => {
    // ARCH-SEC-003: Runtime-Validierung statt `as any`-Cast auf externe Nutzdaten.
    const parsed = TelemetryPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid telemetry payload', details: parsed.error.issues.slice(0, 5) });
    }
    const events = parsed.data.events;
    let accepted = 0;
    for (const ev of events) {
      const rawType = ev.type;
      const rawSource = ev.source;
      const message = ev.message;
      // P-10: Context hart kappen (max. 2 KB im Log), sonst kann ein Client
      // riesige Objekte ins Log schreiben.
      let ctx: unknown = {};
      try {
        const ctxStr = JSON.stringify(ev.context ?? {});
        ctx = ctxStr.length > 2048
          ? { truncated: true, preview: ctxStr.slice(0, 2048) }
          : (ev.context ?? {});
      } catch {
        ctx = {};
      }
      const typeMap = metrics.telemetryByType ?? (metrics.telemetryByType = Object.create(null) as Record<string, number>);
      const sourceMap = metrics.telemetryBySource ?? (metrics.telemetryBySource = Object.create(null) as Record<string, number>);
      const type = capLabel(typeMap, rawType);
      const source = capLabel(sourceMap, rawSource);
      metrics.telemetryEvents = (metrics.telemetryEvents ?? 0) + 1;
      // UI-2026-11-06-003: Inkrement nur auf endlichen Zahlen (kein Erben eines
      // geerbten/vergifteten Werts, kein String-Verkleben).
      bumpLabel(typeMap, type);
      bumpLabel(sourceMap, source);
      // AM-E6-1: Xrun-/Dropout-Events separat aggregieren (Prometheus/Grafana).
      if (rawType === 'xrun' || rawType === 'dropout') {
        metrics.telemetryXruns = (metrics.telemetryXruns ?? 0) + 1;
        const xrunsBySource = metrics.telemetryXrunsBySource ?? (metrics.telemetryXrunsBySource = Object.create(null) as Record<string, number>);
        const xSource = capLabel(xrunsBySource, rawSource);
        bumpLabel(xrunsBySource, xSource);
      }
      accepted += 1;
      // Log-Bremse (DA-006)
      const now = Date.now();
      if (now - telemetryLogWindowMs >= 1000) {
        if (telemetryLogSuppressed > 0) {
          console.log(JSON.stringify({ t: 'telemetry', type: 'throttle', source: 'server', message: `${telemetryLogSuppressed} telemetry line(s) suppressed (log rate limit)`, ctx: {}, ts: now }));
          telemetryLogSuppressed = 0;
        }
        telemetryLogWindowMs = now;
        telemetryLogCount = 0;
      }
      if (telemetryLogCount < TELEMETRY_LOG_PER_SEC) {
        telemetryLogCount += 1;
        console.log(JSON.stringify({ t: 'telemetry', type, source, message, ctx, ts: ev.ts ?? now }));
      } else {
        telemetryLogSuppressed += 1;
      }
    }
    res.status(202).json({ accepted });
  });

  // --- Prometheus-Alerting-Webhook (Discord/Slack/Telegram) --------------------
  // POST /api/alerts/webhook – empfaengt Alertmanager-Webhook-JSON und leitet
  // feuernde/resolvte Alerts an konfigurierte Webhooks weiter:
  //   DISCORD_WEBHOOK, SLACK_WEBHOOK, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID.
  // Ohne konfigurierte Webhooks wird 202 ohne Side-Effects geantwortet.
  //
  // DA-2026-10-17-008: Die Route ist async, hatte aber kein try/catch. Ein
  // Fehler in der Zustellung (DNS, kaputte Webhook-URL, fremder Timeout) wurde
  // damit zur unbehandelten Rejection - Express 4 faengt async-Fehler NICHT ab,
  // die Antwort blieb offen und der Prozess konnte (je nach Node-Flags) sterben.
  // Jetzt: alles in einem try/catch, Fehler werden geloggt und als 502 gemeldet.
  app.post('/api/alerts/webhook', async (req, res) => {
    try {
      const parsedAlerts = AlertsWebhookSchema.safeParse(req.body ?? {});
      if (!parsedAlerts.success) {
        return res.status(400).json({ error: parsedAlerts.error.issues[0]?.message ?? 'invalid payload' });
      }
      const alerts = parsedAlerts.data.alerts ?? [];
    // FLEET-P1-012: Zustellung gemeinsam mit dem Pod-Auto-Stop (server/alertForward.ts).
    const alertTargets = alertTargetsFromEnv();
    const targets = alertTargetNames(alertTargets);

    const format = (a: any) => {
      const labels = a.labels ?? {};
      const inst = labels.instance ?? labels.alertname ?? 'audioMONASTRY';
      const status = String(a.status ?? 'firing').toUpperCase();
      const summary = String(a.annotations?.summary ?? a.annotations?.description ?? labels.alertname ?? 'Alert');
      return `[${status}] ${summary} (${inst})`;
    };

    // OPS-P2-002: Ruhe-Modus (22-07 Uhr, kritische Alarme ausgenommen).
    // Betreiber-Entscheidung vom 2026-09-23. Zurueckgehaltene Alarme landen in
    // einem begrenzten Puffer und werden beim ersten Kontakt nach dem Fenster
    // gebuendelt nachgeliefert - ein Filter, der sie wegwirft, waere Datenverlust.
    const limited = alerts.slice(0, 20);
    const texts = limited.map(format);
    const plan = planDelivery(limited, texts, Date.now(), quietHoursFromEnv());
    if (plan.quiet) {
      for (const text of plan.hold) heldAlerts.push(text, Date.now());
    } else if (heldAlerts.size() > 0) {
      // Nach dem Fenster: erst die Nacht gebuendelt nachliefern, dann das Neue.
      const summary = summarizeHeld(heldAlerts.drain());
      if (summary) plan.deliver.unshift(summary);
    }
    if (heldAlerts.droppedCount() > 0) {
      console.warn(
        `[quiet-hours] Puffer voll - ${heldAlerts.droppedCount()} Alarm(e) nicht aufbewahrt. ` +
          'Das ist ein Fehler, kein Normalbetrieb: ALERT_QUIET_HOURS pruefen.',
      );
    }

    const forwarded = await forwardAlertTexts(plan.deliver, alertTargets);
      res.status(202).json({
        received: alerts.length,
        targets,
        forwarded,
        quietHours: plan.quiet,
        held: plan.hold.length,
      });
    } catch (err) {
      // DA-008: keine unbehandelte Rejection mehr - laut loggen, klar antworten.
      console.error('[alerts/webhook] Zustellung fehlgeschlagen:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(502).json({ error: 'alert delivery failed', code: 'ALERT_FORWARD_FAILED' });
      }
    }
  });

}
