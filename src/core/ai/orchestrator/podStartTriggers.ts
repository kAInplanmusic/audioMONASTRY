/**
 * audioMONASTRY: all eight physical roles use startTrigger=always.
 *
 * Betreiber 2026-12-16: Der App-Server spricht NIE mit Vast und hält keinen
 * Vast-Schlüssel. Ein Start/Fortsetzen ist hier nur ein SIGNAL (`wakeWanted`,
 * `wakeRequestedAt` in `/api/ai/fleet/status`); der eigene Lifecycle-Worker
 * (`scripts/vast-lifecycle-worker.py`) setzt es um. Die App wartet nur auf
 * `/ready` des Pods; eine nicht verfügbare Rolle scheitert sauber.
 * The vis role also serves DeReverb audio jobs.
 * Start, Readiness, Budget-/Kill-Switch und Session-Teardown bleiben geschuetzt.
 */
import { envNumber, type GpuRoleId } from '../../../config/aiInfrastructure';
import { usesVast } from './gpuControl';
import { isAiDisabled, isPseudoGpuFallback, isRoleAllowed, visualsEnabled } from '../aiGate';
import { verifyPaidStart } from './aiStartMode';
import { aiLogger } from './aiLogger';
import { podRouteAllowsGpu } from './podRoleRouting';
import { podQueue, setJobFinishedHook } from './podJobQueue';
import { formatEurPerHour, podCostMeter } from './costTracker';
import {
  fleetMode,
  isAiGenerationTask,
  podBaseUrl,
  podsForTrigger,
  podToken,
  POD_ROLE_IDS,
  POD_START_TRIGGERS,
  type PodRoleId,
  type PodStartTrigger,
} from './podRouting';
import fleetLayout from '../../../../deploy/gpu/pod-fleet.json';
import { isOnDemandPod } from './fleetTiering';
import type { AiTask } from './types';

type PodWakeState = 'off' | 'starting' | 'ready' | 'failed' | 'blocked';
export type PodWakeBlock = 'ai-off' | 'simulation' | 'kill-switch' | 'budget' | 'disabled';

/** GPU-Rollen, die ein Pod abdeckt (für den AI-Schalter je Rolle). */
const POD_GPU_ROLES: Readonly<Record<PodRoleId, readonly GpuRoleId[]>> = {
  brain: ['brain', 'orchestrator'],
  ears: ['ears'],
  voice: ['voiceGen'],
  music: ['music'],
  studio: ['voiceGen'],
  'audio-brain': ['brain', 'orchestrator'],
  song: ['music'],
  vis: ['voiceGen'],
};

interface PodRuntime {
  state: PodWakeState;
  /** Anlass des letzten Weckversuchs (Trigger + Grund). */
  trigger: PodStartTrigger | null;
  reason: string | null;
  since: number | null;
  readyAt: number | null;
  /** Hat die App für diesen Pod ein Start-/Fortsetzen-Signal an den Worker gesetzt? */
  startRequested: boolean;
  /** Offener Weckwunsch an den Lifecycle-Worker (bis bereit/gescheitert/gesperrt). */
  wakeWanted: boolean;
  wakeRequestedAt: number | null;
  block: PodWakeBlock | null;
  error: string | null;
  inflight: Promise<PodWakeResult> | null;
  /** Letzte beobachtete Aktivität (Wecken oder Auftrag) - Grundlage des Auto-Stops. */
  lastActivityAt: number | null;
}

export interface PodIdleReconcileReport {
  /** Zeitpunkt der Prüfung (Serverzeit). */
  checkedAt: number;
  idleMs: number;
  /** Pods, die als untätig gelten (Stopp-Kandidaten für den Worker). */
  idle: PodRoleId[];
  /** Untätige Pods, deren /ready nicht mehr antwortet (vom Worker gestoppt) -> lokal `off`. */
  markedOff: PodRoleId[];
  /** Gesetzt, wenn nicht geprüft wurde (Grund). */
  skipped: string | null;
}

export interface PodWakeResult {
  pod: PodRoleId;
  state: PodWakeState;
  block: PodWakeBlock | null;
  startRequested: boolean;
  message?: string;
}

export interface PodTriggerReport {
  trigger: PodStartTrigger;
  reason: string;
  mode: 'pods' | 'serverless';
  /** Gesetzt, wenn der ganze Lauf gesperrt war (kein Netzwerkaufruf). */
  blocked: PodWakeBlock | null;
  message?: string;
  pods: PodWakeResult[];
}

function freshRuntime(): PodRuntime {
  return { state: 'off', trigger: null, reason: null, since: null, readyAt: null, startRequested: false, wakeWanted: false, wakeRequestedAt: null, block: null, error: null, inflight: null, lastActivityAt: null };
}

let runtimes = new Map<PodRoleId, PodRuntime>(POD_ROLE_IDS.map((pod) => [pod, freshRuntime()]));
let killSwitchGuard: () => boolean = () => true; // fail-closed: solange der Hook nicht gesetzt ist, sperren
let lastReports: PodTriggerReport[] = [];

/** Mutex für atomares Budget-Reserve + Pod-Start (F-2). Verhindert Race Conditions bei gleichzeitigen Triggern. */
let budgetReserveLock: Promise<void> | null = null;
let budgetReserveResolve: (() => void) | null = null;

async function withBudgetReserveLock<T>(fn: () => Promise<T>): Promise<T> {
  while (true) {
    if (!budgetReserveLock) {
      budgetReserveLock = new Promise<void>((resolve) => { budgetReserveResolve = resolve; });
      try {
        return await fn();
      } finally {
        budgetReserveLock = null;
        budgetReserveResolve = null;
      }
    }
    await budgetReserveLock;
  }
}

function rt(pod: PodRoleId): PodRuntime {
  let r = runtimes.get(pod);
  if (!r) {
    r = freshRuntime();
    runtimes.set(pod, r);
  }
  return r;
}

function env(name: string): string {
  if (typeof process === 'undefined' || !process.env) return '';
  return (process.env[name] ?? '').trim();
}

function wakeEnabled(): boolean {
  const raw = env('AI_FLEET_WAKE').toLowerCase();
  return !raw || !['0', 'false', 'no', 'off'].includes(raw);
}

function readyTimeoutMs(): number {
  return Math.max(0, envNumber('AI_POD_READY_TIMEOUT_MS', 600_000));
}

function readyPollMs(): number {
  return Math.max(10, envNumber('AI_POD_READY_POLL_MS', 5_000));
}

const SIMULATION_BLOCK_MESSAGE = 'AI simulation aktiv (CPU-Fallback) – kein Pod-Start, keine GPU, nie „bereit“.';

/** Server-Hook: Kill-Switch (server/killSwitch.ts) sperrt auch das Pod-Wecken. */
export function setPodWakeKillSwitch(guard: () => boolean): void {
  killSwitchGuard = guard;
}

/** env-Variable mit dem Stundenpreis eines Pods (Vast). */
function podPriceEnv(pod: PodRoleId): string {
  return `VAST_POD_EUR_PER_HOUR_${pod.toUpperCase().replace(/-/g, '_')}`;
}

/** Pods ohne gültigen (endlichen, positiven) Stundenpreis – leer außerhalb von Vast. */
export function missingPodPrices(pods: readonly PodRoleId[]): PodRoleId[] {
  if (!usesVast()) return [];
  return pods.filter((pod) => {
    const rate = envNumber(podPriceEnv(pod), Number.POSITIVE_INFINITY);
    return !(Number.isFinite(rate) && rate > 0);
  });
}

/** Planned cost of the selected mixed GPU roles, including tax and reserve. */
export function podFleetEurPerHour(selection: number | readonly PodRoleId[]): number {
  const roles = typeof selection === 'number' ? POD_ROLE_IDS.slice(0, selection) : selection;
  if (usesVast()) {
    if (!roles.length) return 0;
    const rates = roles.map(role => envNumber(podPriceEnv(role), Number.POSITIVE_INFINITY));
    return rates.some(rate => rate <= 0 || !Number.isFinite(rate)) ? Number.POSITIVE_INFINITY
      : rates.reduce((a, b) => a + b, 0) + fleetLayout.budget.unbilledEurPerHourReserve;
  }
  const pools = fleetLayout.gpuPools as Record<string, { id: string; usdPerHour: number }[]>;
  const specs = [...fleetLayout.pods, fleetLayout.visPod];
  const usd = roles.reduce((sum, role) => {
    const pod = specs.find(p => p.role === role);
    const gpu = pod && pools[pod.gpuPool].find(g => g.id === pod.gpuPoolId);
    return sum + (gpu?.usdPerHour ?? 0);
  }, 0);
  return usd * envNumber('AI_USD_TO_EUR', fleetLayout.budget.usdToEur)
    * fleetLayout.budget.taxMultiplier + (roles.length ? fleetLayout.budget.unbilledEurPerHourReserve : 0);
}

/** Whole-fleet budget; an environment override may lower the eight-euro cap. */
export function podFleetMaxEurPerHour(): number {
  return Math.min(fleetLayout.budget.maxEurPerHour, envNumber('AI_MAX_AI_EUR_PER_HOUR', fleetLayout.budget.maxEurPerHour));
}

function activePods(): PodRoleId[] {
  return POD_ROLE_IDS.filter((pod) => rt(pod).state === 'ready' || rt(pod).state === 'starting');
}

/** Pods, die laut lokalem Zustand laufen oder starten (Kosten fallen an). */
export function activePodIds(): PodRoleId[] {
  return activePods();
}

/** FLEET-P1-012: Kostenzähler an den lokalen Pod-Zustand angleichen. */
function syncCostMeter(): void {
  const count = activePods().length;
  podCostMeter.setRate(count, podFleetEurPerHour(activePods()));
}

function podAllowed(pod: PodRoleId): boolean {
  // TODO 3.6: Routing-Schalter off/sim verhindert jeden Pod-Start dieser Rolle.
  return podRouteAllowsGpu(pod) && POD_GPU_ROLES[pod].some((role) => isRoleAllowed(role));
}

async function probeReady(pod: PodRoleId, signal?: AbortSignal): Promise<{ ok: boolean; message?: string }> {
  const base = podBaseUrl(pod);
  if (!base) return { ok: false, message: `Pod-Adresse fehlt (RP_POD_ID_${pod.toUpperCase().replace(/-/g, '_')})` };
  try {
    const resp = await fetch(`${base}/ready`, {
      headers: { Authorization: `Bearer ${podToken()}` },
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    return resp.ok ? { ok: true } : { ok: false, message: `/ready HTTP ${resp.status}` };
  } catch (error) {
    return { ok: false, message: `/ready nicht erreichbar: ${(error as Error).message}` };
  }
}

/**
 * Start-/Fortsetzen-Wunsch an den Lifecycle-Worker vermerken (kein Netzaufruf).
 * Der Worker liest `pods[].wakeWanted` aus `/api/ai/fleet/status` und setzt eine
 * von ihm gestoppte Rolle fort; die App wartet nur auf `/ready`.
 */
function requestStart(pod: PodRoleId): { requested: boolean; message?: string } {
  const r = rt(pod);
  Object.assign(r, { wakeWanted: true, wakeRequestedAt: Date.now() });
  return { requested: true, message: 'Weckwunsch an Lifecycle-Worker gemeldet' };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    // Der Abbruch-Listener muss nach dem normalen Aufloesen wieder abgehaengt werden:
    // die Poll-Schleifen rufen sleep bis zu ~120-mal am SELBEN Signal auf und
    // sammelten sonst Listener an, die nie gebraucht werden.
    const done = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function doWakePod(pod: PodRoleId, trigger: PodStartTrigger, reason: string, signal?: AbortSignal): Promise<PodWakeResult> {
  const r = rt(pod);
  const first = await probeReady(pod, signal);
  if (first.ok) {
    Object.assign(r, { state: 'ready', readyAt: Date.now(), lastActivityAt: Date.now(), wakeWanted: false, error: null, block: null });
    aiLogger.info('fleet pod ready', { pod, trigger, reason, startRequested: false });
    return { pod, state: 'ready', block: null, startRequested: false };
  }
  if (!podBaseUrl(pod)) {
    Object.assign(r, { state: 'failed', error: first.message ?? 'Pod-Adresse fehlt' });
    aiLogger.warn('fleet pod not configured', { pod, trigger, reason, error: r.error });
    return { pod, state: 'failed', block: null, startRequested: false, message: r.error ?? undefined };
  }

  const start = requestStart(pod);
  r.startRequested = start.requested;
  aiLogger.info('fleet pod start requested', { pod, trigger, reason, requested: start.requested, message: start.message });

  const deadline = Date.now() + readyTimeoutMs();
  let last = await probeReady(pod, signal); // sofort pruefen, nicht erst nach einer Warteperiode
  while (!last.ok && podAllowed(pod) && Date.now() < deadline && !signal?.aborted) {
    await sleep(Math.min(readyPollMs(), Math.max(0, deadline - Date.now())), signal);
    last = await probeReady(pod, signal);
  }
  // KI oder Rolle wurde während des Wartens ausgeschaltet: Weckwunsch zurücknehmen, sonst startet der
  // Lifecycle-Worker noch einen bezahlten Pod.
  if (!podAllowed(pod)) {
    const simulation = pod !== 'vis' && isPseudoGpuFallback();
    const block: PodWakeBlock = simulation ? 'simulation' : 'ai-off';
    const message = simulation ? SIMULATION_BLOCK_MESSAGE : 'Rolle wurde während des Startens ausgeschaltet.';
    Object.assign(r, { state: 'blocked', wakeWanted: false, block, error: message });
    aiLogger.warn('fleet pod wake withdrawn', { pod, trigger, reason, block });
    return { pod, state: 'blocked', block, startRequested: start.requested, message };
  }
  if (last.ok) {
    Object.assign(r, { state: 'ready', readyAt: Date.now(), lastActivityAt: Date.now(), wakeWanted: false, error: null, block: null });
    aiLogger.info('fleet pod ready', { pod, trigger, reason, startRequested: start.requested });
    return { pod, state: 'ready', block: null, startRequested: start.requested };
  }
  const message = signal?.aborted ? 'Warten abgebrochen' : `nicht bereit nach ${readyTimeoutMs()} ms (${last.message ?? 'unbekannt'})`;
  Object.assign(r, { state: 'failed', wakeWanted: false, error: message });
  aiLogger.warn('fleet pod not ready', { pod, trigger, reason, error: message, startRequested: start.requested });
  return { pod, state: 'failed', block: null, startRequested: start.requested, message };
}

/** Weckt EINEN Pod (Dedup: ein laufender Versuch je Pod; bereit = sofort zurück). */
function wakePod(pod: PodRoleId, trigger: PodStartTrigger, reason: string, signal?: AbortSignal): Promise<PodWakeResult> {
  const r = rt(pod);
  if (r.state === 'ready') return Promise.resolve({ pod, state: 'ready', block: null, startRequested: r.startRequested });
  if (r.inflight) return r.inflight;
  Object.assign(r, { state: 'starting', trigger, reason, since: Date.now(), block: null, error: null });
  syncCostMeter();
  const run = doWakePod(pod, trigger, reason, signal)
    .catch((error: unknown): PodWakeResult => {
      Object.assign(r, { state: 'failed', wakeWanted: false, error: (error as Error).message });
      return { pod, state: 'failed', block: null, startRequested: false, message: (error as Error).message };
    })
    .finally(() => {
      r.inflight = null;
      syncCostMeter();
      notePodActivity(`pod ${pod} wake finished`);
    });
  r.inflight = run;
  return run;
}

function blockAll(pods: readonly PodRoleId[], block: PodWakeBlock, message: string, trigger: PodStartTrigger, reason: string): PodTriggerReport {
  for (const pod of pods) {
    const r = rt(pod);
    if (r.state !== 'ready') Object.assign(r, { state: 'blocked', wakeWanted: false, block, error: message, trigger, reason });
  }
  const report: PodTriggerReport = {
    trigger,
    reason,
    mode: 'pods',
    blocked: block,
    message,
    pods: pods.map((pod) => ({ pod, state: rt(pod).state, block, startRequested: false, message })),
  };
  aiLogger.warn('fleet pod wake blocked', { trigger, reason, pods, block, message });
  return report;
}

function remember(report: PodTriggerReport): PodTriggerReport {
  lastReports = [report, ...lastReports].slice(0, 10);
  return report;
}

/**
 * Löst einen Start-Trigger aus und wartet, bis die betroffenen Pods bereit
 * (oder gescheitert/gesperrt) sind. `only` begrenzt auf einen Pod (Lazy-Wake
 * aus einem Job heraus).
 */
async function triggerPodStart(
  trigger: PodStartTrigger,
  reason: string,
  options: { only?: PodRoleId; signal?: AbortSignal } = {},
): Promise<PodTriggerReport> {
  // Ohne Visuals startet der vis-Pod nicht mit der Session, nur für einen Auftrag (DeReverb).
  const pods = options.only ? [options.only] : podsForTrigger(trigger).filter((pod) => pod !== 'vis' || visualsEnabled());
  if (fleetMode() !== 'pods') {
    return { trigger, reason, mode: 'serverless', blocked: null, message: 'Serverless-Modus: Endpoints skalieren selbst', pods: [] };
  }
  if (!wakeEnabled()) {
    return remember({ trigger, reason, mode: 'pods', blocked: 'disabled', message: 'AI_FLEET_WAKE=0', pods: pods.map((pod) => ({ pod, state: rt(pod).state, block: 'disabled', startRequested: false })) });
  }
  // S2-U/0.4: "AI simulation" (CPU-Fallback) ruft Vast nie auf und meldet nie
  // "ready" – auch nicht für Pods, die vor dem Umschalten bereit waren.
  // Ausnahme (Betreiber 2026-12-29): der vis-Pod hängt am Visuals-Schalter.
  if (isPseudoGpuFallback()) {
    const message = SIMULATION_BLOCK_MESSAGE;
    const simulated = pods.filter((pod) => pod !== 'vis' || !podAllowed('vis'))
      .map((pod): PodWakeResult => ({ pod, state: 'blocked', block: 'simulation', startRequested: false, message }));
    if (simulated.length === pods.length) {
      return remember({ trigger, reason, mode: 'pods', blocked: 'simulation', message, pods: simulated });
    }
    if (simulated.length > 0) {
      const vis = await triggerPodStart(trigger, reason, { only: 'vis', signal: options.signal });
      return remember({ ...vis, pods: [...simulated, ...vis.pods] });
    }
    // Im lokalen Ersatz hat niemand das Guthaben geprüft: vor dem bezahlten Start nachholen, fail-closed.
    const credit = rt('vis').state === 'ready' ? { allowed: true as const } : await verifyPaidStart();
    if (!credit.allowed) return remember(blockAll(['vis'], 'budget', credit.message, trigger, reason));
  }
  // Betreiber 2026-12-16: Rollenaktivitaet (`lastActivityAt`, Grundlage des Worker-
  // Leerlaufstopps) zaehlt nur echte Auftraege und Weckwuensche JE ROLLE. Ein Trigger
  // bucht deshalb nur die Pods, fuer die er wirklich einen Weckwunsch erzeugt (nicht
  // bereit); bereite Pods gelten durch Praesenz allein nicht als benutzt.
  const pending = pods.filter((pod) => rt(pod).state !== 'ready');
  for (const pod of pending) markPodActivity(pod);
  if (pending.length === 0) {
    return { trigger, reason, mode: 'pods', blocked: null, pods: pods.map((pod) => ({ pod, state: 'ready', block: null, startRequested: rt(pod).startRequested })) };
  }

  aiLogger.info('fleet pod trigger', { trigger, reason, pods: pending });

  // AI-Schalter (INFRA-FEAT-001): bei „AI aus“ startet nichts.
  if (isAiDisabled()) {
    return remember(blockAll(pending, 'ai-off', 'AI ist ausgeschaltet (aiMONK = OFF) – kein Pod-Start.', trigger, reason));
  }
  if (killSwitchGuard()) {
    return remember(blockAll(pending, 'kill-switch', 'Kill-Switch aktiv – kein Pod-Start.', trigger, reason));
  }
  const notAllowed = pending.filter((pod) => !podAllowed(pod));
  if (notAllowed.length > 0) {
    blockAll(notAllowed, 'ai-off', 'Rolle im aktuellen AI-Modus gesperrt.', trigger, reason);
  }
  const allowedAll = pending.filter((pod) => podAllowed(pod));
  // TODO 3.4 (Betreiber 2026-12-16): vis ist Tier 2. Ein nicht verdrahteter, nicht
  // bepreister oder nicht bereiter vis-Pod darf den gemeinsamen Start nie blockieren:
  // er geht nicht in das gemeinsame Budget-Gate und wird nicht abgewartet.
  const tier2 = options.only ? [] : allowedAll.filter((pod) => TIER2_PODS.includes(pod));
  const core = allowedAll.filter((pod) => !tier2.includes(pod));
  // Betriebs-Gate (`VAST_FLEET_GATE=operation`): eine beim Flottenstart gescheiterte Rolle hat weder
  // Adresse noch Preis. Sie sperrt nur sich selbst; ohne Adresse entstehen keine Kosten.
  const absent = usesVast() ? core.filter((pod) => !podBaseUrl(pod) && missingPodPrices([pod]).length > 0) : [];
  const allowed = absent.length < core.length ? core.filter((pod) => !absent.includes(pod)) : core;
  if (allowed !== core) {
    for (const pod of absent) blockAll([pod], 'disabled', `Rolle ${pod} ist nicht gestartet (VAST_POD_URL fehlt).`, trigger, reason);
  }

  // Budget (AI_MAX_AI_EUR_PER_HOUR) VOR dem ersten Netzwerkaufruf.
  // F-2: Atomares Budget-Reserve + Pod-Start, um Race Conditions bei gleichzeitigen Triggern zu vermeiden.
  return await withBudgetReserveLock(async () => {
    const afterStart = new Set<PodRoleId>([...activePods(), ...allowed]);
    const eurPerHour = podFleetEurPerHour([...afterStart]);
    const limit = podFleetMaxEurPerHour();
    const unpriced = missingPodPrices([...afterStart]);
    if (unpriced.length > 0) {
      const message = `${unpriced.map((pod) => `Preis für Pod ${pod} fehlt`).join('; ')} `
        + `(${unpriced.map(podPriceEnv).join(', ')}) – ohne Preis startet kein Pod (fail-closed).`;
      return remember(blockAll(allowed, 'budget', message, trigger, reason));
    }
    if (eurPerHour > limit) {
      const message = `${afterStart.size} Pods kosten ${eurPerHour.toFixed(2)} €/h und übersteigen das AI-Budget von ${limit} €/h (AI_MAX_AI_EUR_PER_HOUR).`;
      return remember(blockAll(allowed, 'budget', message, trigger, reason));
    }

    startTier2(tier2, trigger, reason, eurPerHour, limit, options.signal);
    const results = await Promise.all(allowed.map((pod) => wakePod(pod, trigger, reason, options.signal)));
    const byPod = new Map(results.map((res) => [res.pod, res]));
    const report: PodTriggerReport = {
      trigger,
      reason,
      mode: 'pods',
      blocked: null,
      pods: pods.map((pod) => byPod.get(pod) ?? { pod, state: rt(pod).state, block: rt(pod).block, startRequested: rt(pod).startRequested, message: rt(pod).error ?? undefined }),
    };
    aiLogger.info('fleet pod trigger finished', {
      trigger,
      reason,
      eurPerHour: Number(eurPerHour.toFixed(3)),
      pods: report.pods.map((p) => `${p.pod}:${p.state}`),
    });
    return remember(report);
  });
}

/** Tier-2-Rollen: nie Teil des gemeinsamen Starts (TODO 3.4). */
export const TIER2_PODS: readonly PodRoleId[] = ['vis'];

/** Weckt Tier-2-Pods im Hintergrund, jeden einzeln geprüft (Adresse, Preis, Budget). */
function startTier2(pods: readonly PodRoleId[], trigger: PodStartTrigger, reason: string, coreEurPerHour: number, limit: number, signal?: AbortSignal): void {
  for (const pod of pods) {
    if (!podBaseUrl(pod)) {
      blockAll([pod], 'disabled', `Rolle ${pod} nicht verdrahtet (keine Pod-URL) – gemeinsamer Start läuft ohne sie.`, trigger, reason);
      continue;
    }
    if (missingPodPrices([pod]).length > 0 || coreEurPerHour + podFleetEurPerHour([pod]) > limit) {
      blockAll([pod], 'budget', `Rolle ${pod}: Preis fehlt oder Budget überschritten – gemeinsamer Start läuft ohne sie.`, trigger, reason);
      continue;
    }
    void wakePod(pod, trigger, reason, signal);
  }
}

/** Visuals eingeschaltet (Mixer-Halter): nur der vis-Pod, unabhängig von KI an/aus. */
export function onVisualsSwitchedOn(): Promise<PodTriggerReport> {
  return triggerPodStart('always', 'visuals on', { only: 'vis' });
}

/** Session-Start: alle sieben KI-Pods mit startTrigger=always. */
export function onSessionStartPods(): Promise<PodTriggerReport> {
  return triggerPodStart('always', 'session-start');
}

/**
 * Plugin-Aktivität aus dem Realtime-Hub (Lock geholt bzw. Modus nicht OFF).
 * stemMONK nutzt den bereits beim Session-Start vorgesehenen studio-Pod.
 */
export function onPluginStarted(canonicalPluginId: string | null): Promise<PodTriggerReport> | null {
  if (canonicalPluginId !== 'stem') return null;
  // Der stems-Pod ist schon bereit: kein Start noetig, aber die Nutzung muss als
  // Aktivitaet gebucht werden - sonst stoppt der Leerlauf-Sweeper ihn mitten im Plugin.
  if (rt('studio').state === 'ready' || rt('studio').inflight) {
    markPodActivity('studio');
    return null;
  }
  return triggerPodStart('always', 'stemMONK using studio', { only: 'studio' });
}

export class PodWakeBlockedError extends Error {
  constructor(readonly pod: PodRoleId, readonly block: PodWakeBlock, message: string) {
    super(message);
    this.name = 'PodWakeBlockedError';
  }
}

/**
 * Vor jedem Job im Pod-Modus: Ziel-Pod bereit? Bereit = sofort zurück (keine
 * zusätzliche Latenz). Sonst Lazy-Wake: bei einem Generierungs-Auftrag startet
 * der Trigger `aiGeneration` beide Generierungs-Pods (music + voice), der Job
 * wartet nur auf seinen eigenen. Gesperrt (AI aus, Kill-Switch, Budget) →
 * `PodWakeBlockedError`. Nicht bereit geworden → der Job versucht es trotzdem
 * (der Provider meldet dann den echten Fehler).
 */
export async function ensurePodForJob(pod: PodRoleId, task: AiTask, signal?: AbortSignal): Promise<PodWakeResult> {
  if (isPseudoGpuFallback()) throw new PodWakeBlockedError(pod, 'simulation', SIMULATION_BLOCK_MESSAGE);
  notePodActivity(`job ${task} on ${pod}`);
  const r = rt(pod);
  // FLEET-P1-012: jeder Auftrag zaehlt als Aktivitaet - auch wenn der Pod schon
  // bereit ist und der Aufruf sofort zurueckkehrt.
  markPodActivity(pod);
  if (r.state === 'ready') return { pod, state: 'ready', block: null, startRequested: r.startRequested };
  const trigger = POD_START_TRIGGERS[pod];
  if (trigger === 'aiGeneration' && isAiGenerationTask(task)) {
    // Beide Generierungs-Pods anstoßen (Hintergrund), der Job wartet nur auf seinen.
    void triggerPodStart('aiGeneration', `first ai generation (${task})`).catch(() => { /* geloggt */ });
  }
  const report = await abortable(
    triggerPodStart(trigger, trigger === 'aiGeneration' && isAiGenerationTask(task) ? `first ai generation (${task})` : `lazy wake for job (${task})`, { only: pod }),
    signal,
  );
  const mine = report.pods.find((p) => p.pod === pod) ?? { pod, state: rt(pod).state, block: report.blocked, startRequested: false };
  if (mine.state === 'blocked' && mine.block && mine.block !== 'disabled') {
    throw new PodWakeBlockedError(pod, mine.block, report.message ?? mine.message ?? `Pod ${pod} gesperrt (${mine.block})`);
  }
  return mine;
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('Warten auf Pod abgebrochen'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Warten auf Pod abgebrochen'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** Der Provider meldet: Pod nicht erreichbar → beim nächsten Job neu prüfen. */
export function markPodStale(pod: PodRoleId, why: string): void {
  const r = rt(pod);
  if (r.state !== 'ready') return;
  Object.assign(r, { state: 'off', readyAt: null, error: why });
  syncCostMeter();
  aiLogger.warn('fleet pod marked stale', { pod, error: why });
}

/**
 * Auto-Stop (FLEET-P1-012, Betreiber-Entscheid 2026-10-13: 15 Minuten).
 *
 * Ein Pod, der 15 Minuten weder geweckt wurde noch einen Auftrag gesehen hat,
 * gilt als untätig. Der Wert steht in `AI_POD_AUTOSTOP_IDLE_MS` (Default 15 min)
 * und geht als `autoStop.idleMs` an den Lifecycle-Worker.
 *
 * Betreiber 2026-12-16: Stoppen (nur on-demand-Rollen) entscheidet und tut
 * allein der Worker. Die App liefert die Signale (`lastActivityAt`, `busy`,
 * `candidates`) und gleicht nur ihren lokalen Zustand ab (`reconcileIdlePods`).
 */
const POD_AUTOSTOP_IDLE_DEFAULT_MS = 15 * 60 * 1000;

function podAutoStopIdleMs(): number {
  return envNumber('AI_POD_AUTOSTOP_IDLE_MS', POD_AUTOSTOP_IDLE_DEFAULT_MS);
}

/** Aktivitaet fuer einen Pod vermerken (Wecken, laufender Auftrag, laufende Visuals); nie fuer blosse Anwesenheit. */
export function markPodActivity(pod: PodRoleId, atMs: number = Date.now()): void {
  rt(pod).lastActivityAt = atMs;
}

// Ein beendeter Auftrag zaehlt als Aktivitaet: das Leerlauf-Fenster laeuft ab dem
// Auftrags-ENDE, nicht ab dem Start. Ohne das stoppt ein Pod nach einem langen Lauf
// (LEGO, Stems, Song) unmittelbar nach dem Ergebnis und der Folgeauftrag zahlt den Kaltstart.
setJobFinishedHook((pod) => markPodActivity(pod));

/**
 * Ist gerade jemand im Studio? Solange ja, stoppt der Leerlauf-Aufraeumer nichts:
 * der Betreiber-Entscheid lautet "15 Minuten ohne Session ODER Auftrag". Die
 * Praesenz kommt aus dem Realtime-Hub (server.ts -> noteStudioPresence); ohne diese
 * Sperre konnte ein Pod mitten in einer laufenden Studio-Sitzung gestoppt werden
 * (Widerspruch zu RT-AUDIT-P1-015 "Brain warm halten, solange Nutzer im Studio sind").
 */
let studioSessionActive = false;

/**
 * Praesenzmeldung aus dem Realtime-Hub: nur Session-Zustand fuehren. Betreiber
 * 2026-12-16: Anwesenheit ist App-Aktivitaet (`/api/idle-signal`), keine Rollen-
 * aktivitaet – sie frischt `lastActivityAt` der Pods NICHT auf, sonst stoppt der
 * Lifecycle-Worker on-demand-Rollen waehrend einer Session nie.
 */
export function noteStudioPresence(members: number): void {
  studioSessionActive = members > 0;
}

/**
 * Untaetige Pods (reine Entscheidung, kein Netzaufruf).
 *
 * Kandidat ist ein Pod, den die Flotte selbst gestartet hat (`startRequested`) und der
 * weder laeuft noch wartet (`podBusy`), wenn seit der letzten Aktivitaet die Leerlaufzeit
 * vergangen ist. Zwei Faelle sind bewusst dabei:
 *  - `ready`: der Normalfall.
 *  - `starting`/`failed`: ein Pod, dessen /ready nie 200 wurde (Modell laedt nicht,
 *    Token falsch). Der wird bereits abgerechnet und wurde vorher NIE gestoppt - ein
 *    reines Kostenleck. Die Uhr laeuft ab `since` (Beginn des Weckversuchs).
 * Nicht gestoppt wird, waehrend jemand im Studio ist (`studioSessionActive`).
 */
function autoStopCandidates(nowMs: number, idleMs: number = podAutoStopIdleMs()): PodRoleId[] {
  if (studioSessionActive) return [];
  return POD_ROLE_IDS.filter((pod) => {
    const r = rt(pod);
    if (!r.startRequested) return false; // fremd gestartete Pods nicht anfassen
    if (r.state !== 'ready' && r.state !== 'starting' && r.state !== 'failed') return false;
    if (podBusy(pod)) return false; // laufender/gewarteter Auftrag schuetzt den Pod
    const since = r.lastActivityAt ?? r.readyAt ?? r.since;
    if (since === null) return false;
    return nowMs - since >= idleMs;
  });
}

/**
 * Laeuft oder wartet gerade ein Auftrag auf dem Pod? Der Sweeper darf einen
 * beschaeftigten Pod nicht stoppen: ein Video-/LEGO-Lauf dauert laenger als die
 * Leerlaufzeit, und ein wartender Auftrag hat den Pod gerade erst angefordert.
 */
function podBusy(pod: PodRoleId): boolean {
  const queue = podQueue(pod);
  return queue.runningCount() > 0 || queue.waitingCount() > 0;
}

/**
 * Ist eine nicht erreichbare Rolle planmäßig aus (TODO 4.1)? Nur Abruf-Rollen, und nur solange sie
 * länger als die Leerlaufzeit unbenutzt sind (der Worker hat sie gestoppt) oder gerade starten.
 * Wird sie auf einen Auftrag hin nicht bereit, ist sie benutzt und gescheitert: dann gilt sie als Ausfall.
 */
export function podStandbyExpected(pod: PodRoleId): boolean {
  if (!isOnDemandPod(pod)) return false;
  const r = rt(pod);
  if (r.state === 'starting') return true;
  return !podBusy(pod) && r.lastActivityAt !== null && Date.now() - r.lastActivityAt >= podAutoStopIdleMs();
}

/** Ist das Herunterfahren per AI_FLEET_SLEEP abgeschaltet? Dann auch kein Auto-Stop. */
function sleepDisabled(): boolean {
  const raw = (process.env.AI_FLEET_SLEEP ?? '').trim().toLowerCase();
  return raw !== '' && ['0', 'false', 'off', 'no'].includes(raw);
}

/**
 * Nach einem Serverneustart laufen die Pods weiter, der Modulzustand ist aber weg.
 * Einmal beim Start jede konfigurierte Rolle per `/ready` prüfen (kein Vast-Aufruf)
 * und bereite übernehmen (Aktivität = jetzt), damit der Worker sie nicht sofort als
 * untätig ansieht und die App sie ohne neuen Weckwunsch nutzt.
 */
export async function adoptRunningPods(signal?: AbortSignal): Promise<PodRoleId[]> {
  if (fleetMode() !== 'pods' || !wakeEnabled()) return [];
  const adopted: PodRoleId[] = [];
  for (const pod of POD_ROLE_IDS) {
    if (!podBaseUrl(pod) || rt(pod).state === 'ready') continue;
    if (!(await probeReady(pod, signal)).ok) continue;
    Object.assign(rt(pod), {
      state: 'ready', readyAt: Date.now(), lastActivityAt: Date.now(),
      startRequested: true, wakeWanted: false, error: null, block: null, trigger: null, reason: 'adopted',
    });
    adopted.push(pod);
    aiLogger.info('fleet pod adopted', { pod });
  }
  syncCostMeter();
  return adopted;
}

/** Takt des Leerlauf-Aufraeumers (`AI_POD_AUTOSTOP_SWEEP_MS`, Default 60 s). */
const POD_AUTOSTOP_SWEEP_DEFAULT_MS = 60 * 1000;

export function podAutoStopSweepMs(): number {
  return envNumber('AI_POD_AUTOSTOP_SWEEP_MS', POD_AUTOSTOP_SWEEP_DEFAULT_MS);
}

/** Soll der Leerlauf-Aufraeumer ueberhaupt laufen? (Serverless oder AI_FLEET_SLEEP=0: nein) */
export function podAutoStopActive(): boolean {
  return fleetMode() === 'pods' && !sleepDisabled();
}

/**
 * Leerlauf-Abgleich (kein Vast-Aufruf). Gestoppt wird ausschließlich vom
 * Lifecycle-Worker anhand von `lastActivityAt`/`autoStop` im Status. Die App prüft
 * hier nur, ob ein untätiger Pod noch antwortet: kein `/ready` mehr -> lokal `off`
 * (Kostenzähler folgt), der nächste Auftrag setzt wieder einen Weckwunsch.
 */
export async function reconcileIdlePods(nowMs: number = Date.now(), signal?: AbortSignal): Promise<PodIdleReconcileReport> {
  const idleMs = podAutoStopIdleMs();
  const report: PodIdleReconcileReport = { checkedAt: nowMs, idleMs, idle: [], markedOff: [], skipped: null };
  if (fleetMode() !== 'pods') {
    report.skipped = 'fleet-mode';
    return report;
  }
  if (!wakeEnabled()) {
    report.skipped = 'wake-disabled';
    return report;
  }
  if (sleepDisabled()) {
    report.skipped = 'sleep-disabled';
    return report;
  }
  // Alle bereiten, untätigen Pods – auch während einer Session (der Worker stoppt
  // on-demand-Rollen dann) und auch fremd gestartete: geprüft wird nur /ready.
  report.idle = POD_ROLE_IDS.filter((pod) => {
    const r = rt(pod);
    const since = r.lastActivityAt ?? r.readyAt;
    return r.state === 'ready' && !r.inflight && !podBusy(pod) && since !== null && nowMs - since >= idleMs;
  });
  for (const pod of report.idle) {
    const r = rt(pod);
    if ((await probeReady(pod, signal)).ok) continue;
    if (rt(pod).state !== 'ready' || podBusy(pod)) continue; // TOCTOU: inzwischen wieder benutzt
    Object.assign(r, { state: 'off', readyAt: null, lastActivityAt: null, error: 'vom Lifecycle-Worker gestoppt (/ready antwortet nicht)', trigger: null, reason: null });
    report.markedOff.push(pod);
    aiLogger.info('fleet pod off (idle, no /ready)', { pod, idleMs });
  }
  if (report.markedOff.length > 0) syncCostMeter();
  return report;
}

// ---------------------------------------------------------------------------
// FLEET-P1-012: Aktivitätssignal für den Idle-Timer des Auto-Stops
// ---------------------------------------------------------------------------
let activityListener: ((why: string) => void) | null = null;

/** Der Auto-Stop (fleetAutostop.ts) hängt sich hier an; null hängt ab. */
export function setPodActivityListener(fn: ((why: string) => void) | null): void {
  activityListener = fn;
}

/** Ein Pod wurde benutzt (Job-Start/-Ende, Wake). Nie werfend, nie blockierend. */
export function notePodActivity(why: string): void {
  try {
    activityListener?.(why);
  } catch (error) {
    aiLogger.warn('fleet pod activity listener failed', { error: (error as Error).message });
  }
}

/** Zustand für fleetStatus() (kein Netzwerkaufruf). */
export function podStartTriggerStatus(): Record<string, unknown> {
  const active = activePods();
  return {
    mode: fleetMode(),
    wakeEnabled: wakeEnabled(),
    budget: {
      activePods: active.length,
      eurPerHour: Number(podFleetEurPerHour(active).toFixed(3)),
      maxEurPerHour: podFleetMaxEurPerHour(),
      // FLEET-P1-012: Kostenzeile (deutsch) + laufender Zähler.
      costLine: formatEurPerHour(podFleetEurPerHour(active)),
      meter: podCostMeter.status(),
    },
    pods: POD_ROLE_IDS.map((pod) => {
      const r = rt(pod);
      return {
        pod,
        startTrigger: POD_START_TRIGGERS[pod],
        state: r.state,
        // 0.4: im CPU-Fallback zählt kein Pod als GPU-Erfolg.
        countsAsGpuReady: r.state === 'ready' && (pod === 'vis' || !isPseudoGpuFallback()),
        trigger: r.trigger,
        reason: r.reason,
        since: r.since,
        readyAt: r.readyAt,
        startRequested: r.startRequested,
        // Betreiber 2026-12-16: Signal an den Lifecycle-Worker (fortsetzen/starten).
        wakeWanted: r.wakeWanted,
        wakeRequestedAt: r.wakeRequestedAt,
        block: r.block,
        error: r.error,
        configured: Boolean(podBaseUrl(pod)),
        lastActivityAt: r.lastActivityAt,
      };
    }),
    autoStop: {
      idleMs: podAutoStopIdleMs(),
      sweepMs: podAutoStopSweepMs(),
      candidates: autoStopCandidates(Date.now(), podAutoStopIdleMs()),
      busy: POD_ROLE_IDS.filter((pod) => podBusy(pod)),
    },
    lastTriggers: lastReports.map((rep) => ({ trigger: rep.trigger, reason: rep.reason, blocked: rep.blocked, pods: rep.pods.map((p) => `${p.pod}:${p.state}`) })),
  };
}

/** Nur für Tests. */
export function __resetPodStartTriggers(): void {
  runtimes = new Map(POD_ROLE_IDS.map((pod) => [pod, freshRuntime()]));
  killSwitchGuard = () => false;
  lastReports = [];
  podCostMeter.reset();
}

/** Kill-Switch-Zustand (für den Auto-Stop-Status; Stoppen ist nie gesperrt). */
export function podKillSwitchActive(): boolean {
  try {
    return killSwitchGuard();
  } catch {
    return false;
  }
}
