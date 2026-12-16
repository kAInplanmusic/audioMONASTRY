/**
 * audioMONASTRY · Auto-Stop der Vast-Pods mit Snapshot (FLEET-P1-012)
 * =====================================================================
 * Betreiber-Auftrag 2026-10-13: "Auto-Stop mit Snapshot und Kostensenkung auf
 * 0 €/h". Vorher starteten die Pods per Trigger (podStartTriggers.ts), wurden
 * aber nie wieder beendet – `sleepFleet()` tat im Pod-Modus nichts.
 *
 * ABSCHALTSEQUENZ (feste Reihenfolge, im Bericht unter `steps` belegt):
 *   1. checkpoint  Session-/Studio-Zustand serverseitig schreiben UND prüfen
 *                  (server/sessionRuntime.ts `checkpoint()`: Persistenz-Save +
 *                  Snapshot mit Prüfsumme, Rücklesen des Snapshots).
 *   2. signal      Abbauwunsch (`teardownWanted`) im Flottenstatus vermerken.
 *                  Betreiber 2026-12-16: Die App spricht NIE mit Vast und hält
 *                  keinen Vast-Schlüssel. Gelöscht wird nach der Nutzung allein
 *                  von `scripts/fleet-idle-teardown.py` (0 EUR), während der
 *                  Nutzung stoppt nur `scripts/vast-lifecycle-worker.py`
 *                  on-demand-Rollen. Die App erfährt das Ende über `/ready`
 *                  (podStartTriggers `reconcileIdlePods`).
 *
 * AUSLÖSER:
 *   * Presence: letzter Nutzer verlässt das Studio → nach der Karenz
 *     (`AI_FLEET_AUTOSTOP_GRACE_MS`, sonst `AI_BRAIN_KEEPWARM_GRACE_MS`,
 *     Default 30 min). Rückkehr innerhalb der Karenz bricht ab (fleetWake.ts);
 *     eine Rückkehr während der Sequenz bricht VOR dem Terminieren ab.
 *   * Idle: Pods wurden durch einen Auftrag gestartet, aber niemand ist im
 *     Studio → nach `AI_FLEET_AUTOSTOP_IDLE_MS` (Default 30 min) ohne
 *     Job-Aktivität und mit leerer Warteschlange.
 *
 * ABSICHERUNGEN:
 *   * `AI_FLEET_AUTOSTOP=0` schaltet den Auto-Stop ab (Default an, nur im
 *     Pod-Modus `AI_FLEET_MODE=pods`).
 *   * `AI_FLEET_AUTOSTOP_DRYRUN=1`: Checkpoint läuft, kein Abbauwunsch.
 *   * AI-Schalter, Kill-Switch und Budget sperren nur das STARTEN. Stoppen
 *     senkt Kosten und ist deshalb nie gesperrt (wie `sleepFleet`).
 *   * Idempotent: ein laufender Lauf wird geteilt.
 *   * Fehlerpfad (Checkpoint): Retry (`AI_FLEET_AUTOSTOP_RETRIES`, Default 3, Abstand
 *     `AI_FLEET_AUTOSTOP_RETRY_MS`, Default 2 000 ms), danach laute Warnung
 *     (aiLogger.error + console.error) und Alarm über den Server-Hook
 *     (server.ts → bestehende Alarmzustellung Discord/Slack/Telegram).
 *
 * Kein Audio-Pfad: alles läuft in Timern/Promises im Hintergrund.
 */
import { aiLogger } from './aiLogger';
import { formatEurPerHour, podCostMeter } from './costTracker';
import { podQueueStatus } from './podJobQueue';
import { fleetMode } from './podRouting';
import {
  activePodIds,
  podFleetEurPerHour,
  podKillSwitchActive,
  setPodActivityListener,
} from './podStartTriggers';

/** Namenspräfix der eigenen Pods (Spiegel von pod-fleet.json `namePrefix`, Drift-Test). */
export const POD_NAME_PREFIX = 'audiomonastry-pod-';

export type AutostopReason = 'presence-grace' | 'idle-no-jobs' | 'sleep-fleet' | 'manual';
type AutostopAbort = 'disabled' | 'serverless' | 'rejoined' | 'jobs-running';
type AutostopStep = 'checkpoint' | 'signal';

/** Nachweis, dass der Session-Zustand vor dem Stop geschrieben wurde. */
export interface CheckpointProof {
  ok: boolean;
  revision?: number;
  snapshotId?: string;
  checksum?: string;
  savedAt?: number;
  /** Snapshot zurückgelesen und Prüfsumme gültig. */
  verified?: boolean;
  /** Art der Persistenz (redis/file/memory/supabase …). */
  persistence?: string;
  error?: string;
}

export interface AutostopReport {
  reason: AutostopReason;
  startedAt: number;
  durationMs: number;
  dryRun: boolean;
  ok: boolean;
  aborted: AutostopAbort | null;
  /** Tatsächlich ausgeführte Schritte, in Reihenfolge (Nachweis Snapshot → Stop). */
  steps: AutostopStep[];
  checkpoint: CheckpointProof | null;
  /** Abbauwunsch an Worker/Teardown vermerkt (nicht im Trockenlauf). */
  teardownSignalled: boolean;
  eurPerHourAfter: number;
  costLine: string;
  /** Wurde ein Alarm ausgelöst? */
  alarm: boolean;
  error?: string;
}

export interface FleetAutostopHooks {
  /** Session-/Studio-Zustand schreiben + prüfen (server.ts → sessionRuntime.checkpoint). */
  checkpoint?: () => Promise<CheckpointProof>;
  /** Bestehende Alarmierung (server.ts). Fehler hier stören den Stop nie. */
  alarm?: (message: string, details: Record<string, unknown>) => void | Promise<void>;
}

function env(name: string): string {
  if (typeof process === 'undefined' || !process.env) return '';
  return (process.env[name] ?? '').trim();
}

function flagOn(name: string, fallback: boolean): boolean {
  const raw = env(name).toLowerCase();
  if (!raw) return fallback;
  return !['0', 'false', 'no', 'off'].includes(raw);
}

function envMs(name: string, fallback: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Auto-Stop aktiv? Nur im Pod-Modus; `AI_FLEET_AUTOSTOP=0` schaltet ab. */
export function autostopEnabled(): boolean {
  return fleetMode() === 'pods' && flagOn('AI_FLEET_AUTOSTOP', true);
}

function autostopDryRun(): boolean {
  return flagOn('AI_FLEET_AUTOSTOP_DRYRUN', false);
}

/** Karenz nach dem letzten Leave (eigene Variable, sonst die des Brain-Warmhaltens). */
export function autostopGraceMs(): number {
  return envMs('AI_FLEET_AUTOSTOP_GRACE_MS', envMs('AI_BRAIN_KEEPWARM_GRACE_MS', 1_800_000));
}

/** Idle-Fenster ohne Jobs bei leerer Session. */
function autostopIdleMs(): number {
  return envMs('AI_FLEET_AUTOSTOP_IDLE_MS', 1_800_000);
}

function retries(): number {
  return Math.max(1, Math.min(10, Math.floor(envMs('AI_FLEET_AUTOSTOP_RETRIES', 3))));
}

function retryMs(): number {
  return envMs('AI_FLEET_AUTOSTOP_RETRY_MS', 2_000);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

// ---------------------------------------------------------------------------
// Zustand
// ---------------------------------------------------------------------------

let hooks: FleetAutostopHooks = {};
let membersSource: () => number = () => 0;
let inflight: Promise<AutostopReport> | null = null;
let lastReport: AutostopReport | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let lastActivityAt: number | null = null;
let runs = 0;
/** Offener Abbauwunsch (Betreiber 2026-12-16: umgesetzt von Worker/Teardown, nie von der App). */
let teardownWanted: { reason: AutostopReason; at: number } | null = null;

/** Server-Verdrahtung: Checkpoint und Alarm. */
export function setFleetAutostopHooks(next: FleetAutostopHooks): void {
  hooks = { ...next };
}

/** fleetWake.ts meldet hier, woher die Mitgliederzahl kommt (keine Zirkel-Imports). */
export function setAutostopMembersSource(fn: () => number): void {
  membersSource = fn;
}

function members(): number {
  try {
    return Math.max(0, Math.floor(Number(membersSource()) || 0));
  } catch {
    return 0;
  }
}

function jobsInFlight(): number {
  return podQueueStatus().reduce((sum, q) => sum + q.running.length + q.waiting.length, 0);
}

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const attempts = retries();
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      aiLogger.warn('fleet autostop retry', { step: label, attempt, attempts, error: (error as Error).message });
      if (attempt < attempts) await wait(retryMs());
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function raiseAlarm(report: AutostopReport, message: string): Promise<void> {
  report.alarm = true;
  // Laut: eigene Fehlerzeile UND strukturierter Log (aiLogger).
  console.error(`[fleet-autostop] ALARM: ${message} – Pods laufen evtl. weiter und kosten Geld. `
    + 'Abbau macht allein scripts/fleet-idle-teardown.py bzw. der Lifecycle-Worker.');
  aiLogger.error('fleet autostop FAILED', {
    reason: report.reason,
    message,
    checkpointOk: report.checkpoint?.ok ?? null,
  });
  try {
    await hooks.alarm?.(message, {
      reason: report.reason,
      checkpoint: report.checkpoint,
    });
  } catch (error) {
    aiLogger.error('fleet autostop alarm delivery failed', { error: (error as Error).message });
  }
}

function emptyReport(reason: AutostopReason, startedAt: number): AutostopReport {
  return {
    reason,
    startedAt,
    durationMs: 0,
    dryRun: autostopDryRun(),
    ok: false,
    aborted: null,
    steps: [],
    checkpoint: null,
    teardownSignalled: false,
    eurPerHourAfter: podCostMeter.status().eurPerHour,
    costLine: podCostMeter.status().costLine,
    alarm: false,
  };
}

function finish(report: AutostopReport): AutostopReport {
  report.durationMs = Date.now() - report.startedAt;
  lastReport = report;
  aiLogger.info('fleet autostop finished', {
    reason: report.reason,
    ok: report.ok,
    aborted: report.aborted,
    dryRun: report.dryRun,
    steps: report.steps,
    teardownSignalled: report.teardownSignalled,
    checkpoint: report.checkpoint ? { ok: report.checkpoint.ok, snapshotId: report.checkpoint.snapshotId, revision: report.checkpoint.revision, verified: report.checkpoint.verified } : null,
    costLine: report.costLine,
    durationMs: report.durationMs,
  });
  return report;
}

async function runCheckpoint(report: AutostopReport): Promise<void> {
  report.steps.push('checkpoint');
  if (!hooks.checkpoint) {
    report.checkpoint = { ok: false, error: 'kein Checkpoint-Hook verdrahtet (server.ts)' };
    aiLogger.warn('fleet autostop: no checkpoint hook', { reason: report.reason });
    return;
  }
  try {
    report.checkpoint = await withRetry('checkpoint', async () => {
      const proof = await hooks.checkpoint!();
      if (!proof.ok) throw new Error(proof.error ?? 'Checkpoint meldet ok=false');
      return proof;
    });
    aiLogger.info('fleet autostop: session checkpoint written', {
      snapshotId: report.checkpoint.snapshotId,
      revision: report.checkpoint.revision,
      verified: report.checkpoint.verified,
      persistence: report.checkpoint.persistence,
    });
  } catch (error) {
    report.checkpoint = { ok: false, error: (error as Error).message };
    // Die Pods halten KEINEN Session-Zustand (der liegt auf dem App-Server);
    // der Abbauwunsch verliert deshalb nichts, spart aber Geld. Der fehlende
    // Snapshot wird laut gemeldet – der Intervall-Snapshot läuft weiter.
    await raiseAlarm(report, `Session-Checkpoint vor dem Pod-Stop fehlgeschlagen: ${(error as Error).message}`);
  }
}

async function doAutostop(reason: AutostopReason, force: boolean): Promise<AutostopReport> {
  runs += 1;
  const report = emptyReport(reason, Date.now());
  if (fleetMode() !== 'pods') {
    report.aborted = 'serverless';
    report.ok = true;
    return finish(report);
  }
  if (!autostopEnabled()) {
    report.aborted = 'disabled';
    report.ok = true;
    return finish(report);
  }
  if (!force && members() > 0) {
    report.aborted = 'rejoined';
    report.ok = true;
    return finish(report);
  }
  if (!force && jobsInFlight() > 0) {
    report.aborted = 'jobs-running';
    report.ok = true;
    aiLogger.info('fleet autostop deferred: jobs in flight', { reason, jobs: jobsInFlight() });
    armIdleTimer('autostop deferred (jobs running)');
    return finish(report);
  }

  aiLogger.info('fleet autostop: shutdown sequence started', {
    reason,
    dryRun: report.dryRun,
    killSwitch: podKillSwitchActive(),
    graceMs: autostopGraceMs(),
  });

  // 1. Snapshot VOR dem Beenden.
  await runCheckpoint(report);

  // Rückkehr während des Checkpoints → abbrechen, bevor etwas beendet wird.
  if (!force && members() > 0) {
    report.aborted = 'rejoined';
    report.ok = true;
    aiLogger.info('fleet autostop aborted: member rejoined before terminate', { reason, members: members() });
    return finish(report);
  }

  // 2. Abbauwunsch vermerken – ausgeführt von Worker/Teardown, nie von der App.
  report.steps.push('signal');
  if (report.dryRun) {
    report.ok = true;
    aiLogger.info('fleet autostop DRY-RUN: no teardown signal', { reason });
    return finish(report);
  }
  teardownWanted = { reason, at: Date.now() };
  report.teardownSignalled = true;
  lastActivityAt = null;
  report.ok = true;
  const status = podCostMeter.status();
  report.eurPerHourAfter = status.eurPerHour;
  report.costLine = status.costLine;
  return finish(report);
}

/**
 * Startet die Abschaltsequenz (Checkpoint → Abbauwunsch).
 * Parallele Aufrufe teilen sich denselben Lauf (idempotent). `force` (nur
 * manuell) überspringt die Presence-/Job-Prüfung.
 */
export function runFleetAutostop(reason: AutostopReason, options: { force?: boolean } = {}): Promise<AutostopReport> {
  if (inflight) return inflight;
  cancelIdleTimer();
  inflight = doAutostop(reason, options.force === true)
    .catch(async (error: unknown) => {
      // Darf nie still sterben.
      const report = emptyReport(reason, Date.now());
      report.error = (error as Error).message;
      await raiseAlarm(report, `Auto-Stop abgebrochen: ${report.error}`);
      return finish(report);
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

// ---------------------------------------------------------------------------
// Idle-Timer: Pods durch Auftrag gestartet, Session leer, keine Jobs
// ---------------------------------------------------------------------------

function cancelIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function armIdleTimer(why: string, delayMs = autostopIdleMs()): void {
  if (!autostopEnabled()) return;
  if (members() > 0) return;
  cancelIdleTimer();
  const timer = setTimeout(() => {
    idleTimer = null;
    onIdleTimer();
  }, Math.max(0, delayMs));
  (timer as { unref?: () => void }).unref?.();
  idleTimer = timer;
  aiLogger.info('fleet autostop: idle timer armed', { why, idleMs: delayMs });
}

function onIdleTimer(): void {
  if (members() > 0) return; // Session aktiv → das Presence-Gate übernimmt.
  if (jobsInFlight() > 0) {
    armIdleTimer('jobs still running');
    return;
  }
  const idleMs = autostopIdleMs();
  const since = lastActivityAt ?? 0;
  const elapsed = Date.now() - since;
  if (lastActivityAt !== null && elapsed < idleMs) {
    armIdleTimer('activity within idle window', idleMs - elapsed);
    return;
  }
  void runFleetAutostop('idle-no-jobs');
}

/** Pod-Aktivität (Job/Wake). Bei leerer Session startet bzw. verlängert sie den Idle-Timer. */
function noteFleetActivity(why: string): void {
  lastActivityAt = Date.now();
  if (members() === 0) armIdleTimer(why);
}

setPodActivityListener(noteFleetActivity);

/**
 * Presence aus fleetWake.ts: jemand ist im Studio → Idle-Timer verwerfen
 * (die Karenz nach dem letzten Leave läuft in fleetWake).
 */
export function onAutostopPresence(memberCount: number): void {
  if (memberCount > 0) {
    cancelIdleTimer();
    teardownWanted = null; // wieder jemand im Studio: Abbauwunsch hinfällig
  }
}

/** Zustand für fleetStatus() (kein Netzwerkaufruf). */
export function fleetAutostopStatus(): Record<string, unknown> {
  const active = activePodIds();
  const meter = podCostMeter.status();
  return {
    enabled: autostopEnabled(),
    dryRun: autostopDryRun(),
    graceMs: autostopGraceMs(),
    idleMs: autostopIdleMs(),
    namePrefix: POD_NAME_PREFIX,
    running: inflight !== null,
    idleTimerArmed: idleTimer !== null,
    lastActivityAt,
    runs,
    teardownWanted,
    runningPods: active.length,
    eurPerHour: Number(podFleetEurPerHour(active).toFixed(3)),
    costLine: formatEurPerHour(podFleetEurPerHour(active)),
    costMeter: meter,
    lastReport,
  };
}

/** Nur für Tests. */
export function __resetFleetAutostop(): void {
  cancelIdleTimer();
  inflight = null;
  lastReport = null;
  lastActivityAt = null;
  runs = 0;
  teardownWanted = null;
  hooks = {};
}
