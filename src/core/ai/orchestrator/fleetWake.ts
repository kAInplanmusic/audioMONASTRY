/**
 * audioMONASTRY · AI-Orchestrator – Session-Wake der GPU-Flotte
 * =============================================================
 * Die App weckt Rollen nur über Signale: im Pod-Modus (der einzige Modus, seit
 * Vast der Provider ist) heißt Wecken `/ready` prüfen bzw. über
 * podStartTriggers einen Weckwunsch (`wakeWanted`) für den Lifecycle-Worker
 * vermerken. Betreiber 2026-12-16: Die App hält keinen Vast-Schlüssel und ruft
 * die Vast-API nie auf; Starten/Fortsetzen/Stoppen macht allein
 * `scripts/vast-lifecycle-worker.py`, das Löschen nach der Nutzung
 * `scripts/fleet-idle-teardown.py`. Der frühere Serverless-Pfad
 * (`workersMin` per Vast-REST) ist entfernt.
 *
 * DREI KANTEN, DIE HIER DURCHGESETZT WERDEN (Konstitution §2/§4):
 *
 *     **AI-Schalter (INFRA-FEAT-001):** Der Betriebsmodus aus `aiGate.ts` ist
 *     bindend. Bei `off` wird die Flotte GAR NICHT geweckt (kein Weckwunsch);
 *     Schlafenlegen bleibt erlaubt (es senkt nur die Kosten).
 *   * **Visual-Regel (INFRA-FEAT-002):** `wakeFleet()` weckt nur die
 *     immer-Rollen. Visual-Rollen (imageHq/videoReal/videoAbstract) starten
 *     ausschließlich bei Abruf – `wakeRoleOnDemand()` – und fallen danach per
 *     Idle-Timer wieder auf `workersMin=0`.
 *   * **Budget (INFRA-FEAT-003):** Vor jedem Netzwerkaufruf prüft
 *     `assertFleetHourlyBudget` die laufenden Kosten inkl. Hetzner-Anteil.
 *
 * Konfiguration:
 *   AI_FLEET_WAKE=0       deaktiviert das Aufwecken (kein Netzwerkverkehr)
 *   AI_FLEET_SLEEP=0      deaktiviert das Zurücksetzen
 *   AI_VISUAL_IDLE_MS     Idle-Fenster der Visual-Rollen (Default 900_000)
 */
import type { GpuRoleId } from '../../../config/aiInfrastructure';
import {
  AI_HETZNER_EUR_PER_HOUR,
  alwaysOnRoles,
  assertFleetHourlyBudget,
  estimateFleetEurPerHour,
  fleetBudgetReport,
  isVisualRole,
} from '../../../config/aiInfrastructure';
import { aiStartModeStatus, fleetHealth } from './aiStartMode';
import { fleetTieringDecisions } from './fleetTiering';
import { aiGateStatus, isAiDisabled, isGpuTrafficAllowed, isPseudoGpuFallback, isRoleAllowed, roleBlockCode } from '../aiGate';
import { aiLogger } from './aiLogger';
import { auditRoleEndpointIds, resolveGpuRoles, type GpuRoleDefinition, type ResolvedGpuRole } from './endpointRegistry';
import { resolveCanonicalPluginId } from '../../../plugins/legacyAliases';
import { podQueueStatus, __resetPodQueues } from './podJobQueue';
import { podUsageStatus, __resetPodUsage } from './podUsage';
import { fleetMode, podBaseUrl, podRoleFor, podToken } from './podRouting';
import type { WarmupResult } from './vastProvider';
import {
  onPluginStarted,
  onSessionStartPods,
  podStartTriggerStatus,
  __resetPodStartTriggers,
  type PodTriggerReport,
} from './podStartTriggers';
import {
  __resetFleetAutostop,
  autostopEnabled,
  autostopGraceMs,
  fleetAutostopStatus,
  onAutostopPresence,
  runFleetAutostop,
  setAutostopMembersSource,
  type AutostopReport,
} from './fleetAutostop';

/** Grund, warum ein Flotten-Lauf gar nicht erst gestartet wurde. */
type FleetBlockReason = 'ai-off' | 'simulation' | 'visuals-off' | 'budget';

/** Status einer Rolle nach einem Wake-/Sleep-Lauf. */
interface FleetRoleStatus {
  role: GpuRoleId;
  endpointId: string;
  configured: boolean;
  /** Konnte `workersMin` gesetzt werden? (best effort) */
  workersMinSet: boolean;
  /** `task` = Warmup-Job möglich; `endpoint` = nur workersMin. */
  warmupMode: GpuRoleDefinition['warmupMode'];
  warmup: WarmupResult | null;
  error?: string;
  /** Rolle war von diesem Lauf absichtlich ausgenommen (kein Fehler). */
  skipped?: boolean;
}

/** Ergebnis eines Flotten-Laufs. */
export interface FleetReport {
  action: 'wake' | 'sleep';
  startedAt: number;
  durationMs: number;
  ok: boolean;
  /** Gesetzt, wenn AI-Modus oder Budget den Lauf verhindert haben. */
  blocked: FleetBlockReason | null;
  /** Klartext zum Block (Log/Statusantwort). */
  reason?: string;
  roles: FleetRoleStatus[];
  /** FLEET-P1-012: Pod-Modus – Bericht der Abschaltsequenz (Snapshot → Terminate). */
  autostop?: AutostopReport;
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

function flagEnabled(name: string): boolean {
  const raw = env(name);
  if (!raw) return true;
  return !['0', 'false', 'no', 'off'].includes(raw.toLowerCase());
}

/** Idle-Fenster, nach dem eine bei Abruf gestartete Visual-Rolle auf 0 fällt. */
function visualIdleMs(): number {
  const raw = Number(env('AI_VISUAL_IDLE_MS') || 900_000);
  return Number.isFinite(raw) && raw >= 0 ? raw : 900_000;
}

/** Ein Rollen-Status im Wake-/Sleep-Lauf (ohne Endpoint-ID → nicht konfiguriert). */
function unconfiguredStatus(role: ResolvedGpuRole, error: string): FleetRoleStatus {
  return {
    role: role.role,
    endpointId: '',
    configured: false,
    workersMinSet: false,
    warmupMode: role.warmupMode,
    warmup: null,
    error,
  };
}

/** Weckt eine einzelne Rolle (nur Pod-Modus; der Serverless-Pfad ist entfernt). */
async function wakeRole(role: ResolvedGpuRole, signal?: AbortSignal): Promise<FleetRoleStatus> {
  if (fleetMode() === 'pods') return podRoleStatus(role, signal);
  return unconfiguredStatus(role, 'Serverless-Pfad entfernt (Steuerung nur über den Lifecycle-Worker)');
}

/**
 * Pod-Modus: Pods laufen dauerhaft mit allen Modellen im VRAM (gestartet über
 * `scripts/vast-pods.py up`). "Wecken" heißt hier nur: Bereitschaft abfragen
 * (`GET /ready`). Es gibt kein workersMin und keinen Warmup-Job.
 */
async function podRoleStatus(role: ResolvedGpuRole, signal?: AbortSignal): Promise<FleetRoleStatus> {
  const pod = podRoleFor(role.role);
  const base = pod ? podBaseUrl(pod) : '';
  if (!pod || !base) {
    return unconfiguredStatus(role, pod ? `Pod fehlt (RP_POD_ID_${pod.toUpperCase()})` : 'keine Instanz für diese Rolle');
  }
  let ok = false;
  let message: string | undefined;
  try {
    const resp = await fetch(`${base}/ready`, {
      headers: { Authorization: `Bearer ${podToken()}` },
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    ok = resp.ok;
    if (!ok) message = `Pod ${pod}: ${resp.status}`;
  } catch (error) {
    message = `Pod ${pod} nicht erreichbar: ${(error as Error).message}`;
  }
  return {
    role: role.role,
    endpointId: base,
    configured: true,
    workersMinSet: ok,
    warmupMode: role.warmupMode,
    warmup: { role: role.role, ok, models: role.preload, message },
  };
}

/** Eine Rolle ist bereit, wenn sie geweckt wurde – Task-Rollen zusätzlich per Warmup. */
function roleReady(status: FleetRoleStatus): boolean {
  if (status.skipped) return true;
  if (!status.configured) return true;
  if (status.warmupMode === 'endpoint') return status.workersMinSet;
  return status.warmup?.ok === true;
}

export interface WakeOptions {
  /** Rollen, die geweckt werden sollen (Default: alle immer-Rollen). */
  roles?: readonly GpuRoleId[];
  /** Anlass: Studiostart (`session`) oder Visual-Abruf (`visual-on-demand`). */
  purpose?: 'session' | 'visual-on-demand';
  signal?: AbortSignal;
}

/** Nimmt die alte Signatur (`wakeFleet(signal)`) und die neue (`wakeFleet(options)`) an. */
function normalizeWakeOptions(input?: AbortSignal | WakeOptions): WakeOptions {
  if (!input) return {};
  if (typeof (input as AbortSignal).aborted === 'boolean') return { signal: input as AbortSignal };
  return input as WakeOptions;
}

let inflightWake: Promise<FleetReport> | null = null;

/**
 * Weckt die Flotte: `workersMin=1` je Endpoint plus (bei Task-Rollen) einen
 * Warmup-Job pro Rolle. Parallel laufende Aufrufe teilen sich denselben Lauf.
 *
 * Ohne `roles` werden NUR die immer-Rollen geweckt (INFRA-FEAT-002). Visuals
 * kommen ausschließlich über `wakeRoleOnDemand()` bzw. einen expliziten
 * `roles`-Eintrag hoch – und nur im Modus `on-with-visuals`.
 */
export async function wakeFleet(input?: AbortSignal | WakeOptions): Promise<FleetReport> {
  if (inflightWake) return inflightWake;
  inflightWake = doWake(normalizeWakeOptions(input)).finally(() => {
    inflightWake = null;
  });
  return inflightWake;
}

/** Rollen, die ein Wake-Lauf ohne explizite Auswahl anfassen darf. */
function defaultWakeRoles(resolved: readonly ResolvedGpuRole[]): ResolvedGpuRole[] {
  return resolved.filter((role) => !isVisualRole(role.role));
}

/** Bericht, wenn AI-Modus oder Budget den Lauf verhindern (ohne Netzwerk). */
function blockedReport(
  resolved: readonly ResolvedGpuRole[],
  blocked: FleetBlockReason,
  reason: string,
  /** Rollen, die dieser Lauf angefasst hätte. */
  intended: readonly GpuRoleId[],
): FleetReport {
  return {
    action: 'wake',
    startedAt: Date.now(),
    durationMs: 0,
    ok: false,
    blocked,
    reason,
    roles: resolved.map((role) => {
      const inScope = intended.includes(role.role);
      return {
        role: role.role,
        endpointId: role.endpointId,
        configured: Boolean(role.endpointId),
        workersMinSet: false,
        warmupMode: role.warmupMode,
        warmup: null,
        skipped: true,
        error: inScope ? reason : 'nicht im Scope dieses Laufs',
      };
    }),
  };
}

async function doWake(options: WakeOptions): Promise<FleetReport> {
  const startedAt = Date.now();
  const resolved = resolveGpuRoles();
  const requested = options.roles && options.roles.length > 0
    ? resolved.filter((role) => options.roles!.includes(role.role))
    : defaultWakeRoles(resolved);
  const intended = requested.map((role) => role.role);

  if (!flagEnabled('AI_FLEET_WAKE')) {
    return {
      action: 'wake',
      startedAt,
      durationMs: 0,
      ok: true,
      blocked: null,
      roles: resolved.map((role) => unconfiguredStatus(role, 'AI_FLEET_WAKE disabled')),
    };
  }

  // INFRA-FEAT-001: Bei „AI aus“ startet nichts – kein PATCH, kein Warmup.
  if (isAiDisabled()) {
    const reason = 'AI ist ausgeschaltet (aiMONK = OFF) – kein Vast-Start, nur Hetzner-Kosten.';
    aiLogger.info('fleet wake blocked: ai disabled', { roles: intended });
    return blockedReport(resolved, 'ai-off', reason, intended);
  }

  // S2-U: "AI simulation" weckt keine GPU-Rolle und meldet nie "bereit".
  if (isPseudoGpuFallback()) {
    const reason = 'AI simulation aktiv (CPU-Fallback) – kein Vast-Start, keine GPU.';
    aiLogger.info('fleet wake blocked: ai simulation', { roles: intended });
    return blockedReport(resolved, 'simulation', reason, intended);
  }

  // INFRA-FEAT-002: Visual-Rollen nur bei Abruf und nur mit Visual-Freigabe.
  const blockedVisuals = requested.filter((role) => isVisualRole(role.role) && !isRoleAllowed(role.role));
  if (blockedVisuals.length > 0) {
    const names = blockedVisuals.map((role) => role.role).join(', ');
    const reason = `Visual-Rolle(n) ${names} im Modus "AI ohne Visualisierung" gesperrt `
      + '(Visuals nur bei aiMONK = PRO bzw. AI_MODE=on-with-visuals).';
    aiLogger.warn('fleet wake blocked: visuals disabled', { roles: blockedVisuals.map((r) => r.role) });
    return blockedReport(resolved, 'visuals-off', reason, intended);
  }

  const toWake = requested.filter((role) => isRoleAllowed(role.role));
  const toWakeRoles = toWake.map((role) => role.role);

  // INFRA-FEAT-003: Budget-Gate VOR dem ersten Netzwerkaufruf.
  try {
    assertFleetHourlyBudget(toWakeRoles, AI_HETZNER_EUR_PER_HOUR);
  } catch (error) {
    const reason = (error as Error).message;
    aiLogger.error('fleet wake blocked by hourly budget', {
      roles: toWakeRoles,
      estimatedEurPerHour: estimateFleetEurPerHour(toWakeRoles) + AI_HETZNER_EUR_PER_HOUR,
      error: reason,
    });
    return blockedReport(resolved, 'budget', reason, intended);
  }

  const woken = await Promise.all(toWake.map((role) => wakeRole(role, options.signal)));
  const wokenByRole = new Map(woken.map((status) => [status.role, status]));
  const roles = resolved.map((role): FleetRoleStatus => {
    const status = wokenByRole.get(role.role);
    if (status) return status;
    return {
      role: role.role,
      endpointId: role.endpointId,
      configured: Boolean(role.endpointId),
      workersMinSet: false,
      warmupMode: role.warmupMode,
      warmup: null,
      skipped: true,
      error: isVisualRole(role.role) ? 'Visual-Rolle: startet nur bei Abruf' : 'nicht im Scope dieses Laufs',
    };
  });

  const ok = roles.every(roleReady);
  const report: FleetReport = {
    action: 'wake',
    startedAt,
    durationMs: Date.now() - startedAt,
    ok,
    blocked: null,
    roles,
  };
  aiLogger.info('fleet wake finished', {
    ok,
    purpose: options.purpose ?? 'session',
    estimatedEurPerHour: estimateFleetEurPerHour(toWakeRoles) + AI_HETZNER_EUR_PER_HOUR,
    durationMs: report.durationMs,
    roles: roles.map((r) => `${r.role}:${r.skipped ? 'skipped' : roleReady(r) ? 'ready' : r.error ?? r.warmup?.message ?? 'pending'}`),
  });
  return report;
}

let visualSleepTimers = new Map<GpuRoleId, ReturnType<typeof setTimeout>>();

/** Flotte schlafen legen: Pod-Modus = Auto-Stop (Checkpoint → Checkpoint; Abbau über fleet-idle-teardown.py). */
export async function sleepFleet(_signal?: AbortSignal): Promise<FleetReport> {
  const startedAt = Date.now();
  const resolved = resolveGpuRoles();

  if (!flagEnabled('AI_FLEET_SLEEP')) {
    return {
      action: 'sleep',
      startedAt,
      durationMs: 0,
      ok: true,
      blocked: null,
      roles: resolved.map((role) => unconfiguredStatus(role, 'AI_FLEET_SLEEP disabled')),
    };
  }

  if (fleetMode() === 'pods') {
    // FLEET-P1-012: Im Pod-Modus heißt Schlafenlegen nur Session-Checkpoint
    // (fleetAutostop.ts, prüft Presence und laufende Jobs selbst). Gelöscht wird
    // ausschließlich über `scripts/fleet-idle-teardown.py`.
    if (!autostopEnabled()) {
      return {
        action: 'sleep',
        startedAt,
        durationMs: 0,
        ok: true,
        blocked: null,
        roles: resolved.map((role) => ({ ...unconfiguredStatus(role, 'Pod-Modus ohne Auto-Stop (AI_FLEET_AUTOSTOP=0): Abbau über fleet-idle-teardown.py'), skipped: true })),
      };
    }
    const autostop = await runFleetAutostop('sleep-fleet');
    if (autostop.ok && !autostop.aborted && !autostop.dryRun) keepWarm.warm = false;
    return {
      action: 'sleep',
      startedAt,
      durationMs: Date.now() - startedAt,
      ok: autostop.ok,
      blocked: null,
      reason: autostop.aborted ? `Auto-Stop abgebrochen (${autostop.aborted})` : autostop.error,
      roles: resolved.map((role) => ({ ...unconfiguredStatus(role, 'Pod-Modus: Auto-Stop (Snapshot → Checkpoint; Abbau über fleet-idle-teardown.py)'), skipped: true })),
      autostop,
    };
  }

  // Kein Pod-Modus: nichts zu tun (die App spricht nie mit Vast).
  return {
    action: 'sleep',
    startedAt,
    durationMs: Date.now() - startedAt,
    ok: true,
    blocked: null,
    roles: resolved.map((role) => ({ ...unconfiguredStatus(role, 'Serverless-Pfad entfernt'), skipped: true })),
  };
}

/** Reiner Zustandsbericht (kein Netzwerkaufruf) – für API und MCP. */
export function fleetStatus(): Record<string, unknown> {
  const resolved = resolveGpuRoles();
  const roleIds = resolved.map((role) => role.role);
  const gate = aiGateStatus(roleIds);
  const allowed = resolved.filter((role) => isRoleAllowed(role.role)).map((role) => role.role);
  const budget = fleetBudgetReport(allowed, AI_HETZNER_EUR_PER_HOUR);
  // INFRA-VAST-007: Endpoint-ID-Wächter und Visual-Breaker sind Teil des
  // Statusberichts. `strict: false`, weil ein Statusbericht nie werfen darf –
  // den harten Abbruch macht der Start von `providerRouter`.
  const endpointAudit = auditRoleEndpointIds({ roles: resolved, strict: false });
  return {
    enabled: flagEnabled('AI_FLEET_WAKE'),
    wakeEnabled: flagEnabled('AI_FLEET_WAKE'),
    sleepEnabled: flagEnabled('AI_FLEET_SLEEP'),
    credentialConfigured: Boolean(podToken()),
    // INFRA-FEAT-001/002/003: Modus, erlaubte Rollen und Kostenrahmen im Status.
    aiMode: gate.mode,
    aiModeSource: gate.source,
    // 0.4/S2-U: CPU-Fallback ("AI simulation") ist immer `degraded` und nie ein
    // GPU-Erfolg; der Startmodus steht sichtbar im Status.
    health: fleetHealth(),
    pseudoGpuFallback: gate.pseudoGpuFallback,
    gpuSuccessPossible: isGpuTrafficAllowed(),
    startMode: aiStartModeStatus(),
    tiering: fleetTieringDecisions(),
    aiEnabled: gate.aiEnabled,
    visualsEnabled: gate.visualsEnabled,
    allowedRoles: gate.allowedRoles,
    blockedRoles: gate.blockedRoles,
    alwaysOnRoles: alwaysOnRoles(),
    visualIdleMs: visualIdleMs(),
    // INFRA-VAST-007: sichtbar machen, ob Rollen Endpoint-IDs teilen und ob
    // ein Visual-Breaker offen ist (Diagnose ohne Log-Zugriff).
    endpointAudit: {
      ok: endpointAudit.ok,
      legacyFallback: endpointAudit.legacyFallback,
      collisions: endpointAudit.collisions,
      message: endpointAudit.message,
    },
    visionBreakers: {},
    // RT-AUDIT-P1-015: Warmhalten während aktiver Studio-Session.
    brainKeepWarm: brainKeepWarmStatus(),
    // FLEET-P1-001: Start-Trigger je Pod (Zustand, Anlass, Budget) und
    // FLEET-P1-009: Prioritäts-Warteschlange je Pod (TTS > SFX > LEGO).
    podStartTriggers: podStartTriggerStatus(),
    podQueues: podQueueStatus(),
    // TODO 4.5: belegte Zeit, Kosten je Auftrag (Laufzeit × gebuchter Preis) und VRAM je Rolle.
    podUsage: podUsageStatus(),
    // FLEET-P1-012: Auto-Stop (Snapshot → Terminate), laufende Pods, Kostenzeile.
    autostop: fleetAutostopStatus(),
    budget: {
      gpuEurPerHour: budget.gpuEurPerHour,
      hetznerEurPerHour: budget.hetznerEurPerHour,
      totalEurPerHour: budget.totalEurPerHour,
      maxEurPerHour: budget.hourly.limit,
      withinLimit: budget.hourly.withinLimit,
      violation: budget.hourly.violation,
      target: budget.target,
      storage: budget.storage,
    },
    roles: resolved.map((role) => ({
      role: role.role,
      label: role.label,
      endpointName: role.endpointName,
      endpointId: role.endpointId,
      configured: Boolean(role.endpointId),
      usingLegacyEndpoint: role.usingLegacyEndpoint,
      gpuId: role.gpuId,
      gpuCount: role.gpuCount,
      vramBudgetGb: role.vramBudgetGb,
      warmupMode: role.warmupMode,
      tasks: [...role.tasks],
      preload: [...role.preload],
      allowed: isRoleAllowed(role.role),
      blockCode: roleBlockCode(role.role),
      visual: isVisualRole(role.role),
    })),
  };
}

/** Rollen, die ein Session-Wake anfasst (immer-Rollen ohne Visuals). */
export function sessionWakeRoles(): GpuRoleId[] {
  return defaultWakeRoles(resolveGpuRoles()).map((role) => role.role);
}

// ---------------------------------------------------------------------------
// RT-AUDIT-P1-015: Brain warm halten, solange die Studio-Session aktiv ist
// ---------------------------------------------------------------------------
//
// Vorher: Der Brain fiel während einer laufenden Session kalt, sobald 20 min
// kein AI-Request kam (SessionManager-Idle → sleepFleet) bzw. Vast-Pods
// idleTimeout griff – der nächste Prompt zahlte den vollen Kaltstart (~158 s
// live belegt). Jetzt hängt das Warmhalten an der ANWESENHEIT im Studio:
//
//   * erster Nutzer betritt die Session → Brain wecken (`workersMin=1` +
//     Warmup) – über `wakeFleet`, also mit AI-Schalter- und Budget-Gate
//     (budget.fleetMaxEurPerHour).
//   * solange ≥ 1 Nutzer da ist → `sleepFleet` aus dem AI-Idle-Timer wird
//     unterdrückt (`shouldSuppressScaleToZero`), mit Log-Zeile als Nachweis.
//   * letzter Nutzer geht → nach `AI_BRAIN_KEEPWARM_GRACE_MS` (Default 15 min)
//     `sleepFleet` (workersMin=0). Wer innerhalb der Frist zurückkommt, findet
//     den Brain noch warm vor; der Timer wird verworfen.
//
// Jede Zustandsänderung schreibt eine `brain keep-warm`-Logzeile (aiLogger, JSON).

/** Karenzzeit nach dem letzten Leave, bevor die Flotte auf 0 fällt. */
export function brainKeepWarmGraceMs(): number {
  const raw = Number(env('AI_BRAIN_KEEPWARM_GRACE_MS') || 900_000);
  return Number.isFinite(raw) && raw >= 0 ? raw : 900_000;
}

interface KeepWarmState {
  members: number;
  /** Brain wurde für diese Session geweckt (und nicht wieder schlafen gelegt). */
  warm: boolean;
  sleepTimer: ReturnType<typeof setTimeout> | null;
  lastWake: Promise<FleetReport | PodTriggerReport> | null;
}

let keepWarm: KeepWarmState = { members: 0, warm: false, sleepTimer: null, lastWake: null };

// FLEET-P1-012: Der Auto-Stop liest die Mitgliederzahl von hier (bricht ab,
// wenn jemand während der Sequenz zurückkommt).
setAutostopMembersSource(() => keepWarm.members);

/** Ist gerade mindestens ein Nutzer (kein Listener) im Studio? */
export function isStudioSessionActive(): boolean {
  return keepWarm.members > 0;
}

/**
 * Gate für den AI-Idle-Timer (SessionManager.onScaleToZero): solange Nutzer im
 * Studio sind, wird NICHT schlafen gelegt – sonst trifft der nächste Prompt
 * einen Kaltstart. Liefert true, wenn unterdrückt wurde (mit Log-Nachweis).
 */
export function shouldSuppressScaleToZero(source = 'ai-idle'): boolean {
  if (!isStudioSessionActive()) return false;
  aiLogger.info('brain keep-warm: scale-to-zero suppressed (studio session active)', {
    source,
    members: keepWarm.members,
  });
  return true;
}

/**
 * Meldet die aktuelle Mitgliederzahl der Studio-Session (ohne Listener wie
 * /master-out und /visual-out). Aufgerufen vom Realtime-Hub bei Join/Leave/
 * Disconnect. Kein Audio-Pfad, kein Blockieren: der Wake läuft im Hintergrund.
 */
export function onStudioPresence(memberCount: number): Promise<FleetReport | PodTriggerReport> | null {
  const count = Math.max(0, Math.floor(Number(memberCount) || 0));
  const previous = keepWarm.members;
  keepWarm.members = count;
  onAutostopPresence(count);

  if (count > 0) {
    if (keepWarm.sleepTimer) {
      clearTimeout(keepWarm.sleepTimer);
      keepWarm.sleepTimer = null;
      aiLogger.info('brain keep-warm: rejoin within grace, sleep cancelled', { members: count });
    }
    // FLEET-P1-012: im Pod-Modus bei JEDEM ersten Join prüfen (nicht nur bei
    // !warm) – der Auto-Stop kann die Pods zwischendurch terminiert haben
    // (z. B. Idle-Timer). Bereite Pods kosten hier keinen Netzwerkaufruf.
    if (previous === 0 && fleetMode() === 'pods') {
      // FLEET-P1-001: Pod-Modus – Session-Start weckt die immer-an-Pods
      // RP1 brain + RP2 ears (startTrigger "always"), mit AI-Schalter,
      // Kill-Switch und Budget-Gate (podStartTriggers.ts).
      aiLogger.info('brain keep-warm: first member joined, starting always-on pods', { members: count, pods: ['brain', 'ears'] });
      const wake = onSessionStartPods().then((report) => {
        const brain = report.pods.find((p) => p.pod === 'brain');
        keepWarm.warm = report.blocked === null && brain?.state === 'ready';
        aiLogger.info('brain keep-warm: pod wake result', {
          blocked: report.blocked,
          reason: report.message,
          pods: report.pods.map((p) => `${p.pod}:${p.state}`),
          warm: keepWarm.warm,
        });
        return report;
      }).catch((error: unknown) => {
        keepWarm.warm = false;
        aiLogger.error('brain keep-warm: pod wake failed', { error: (error as Error).message });
        throw error;
      });
      keepWarm.lastWake = wake;
      return wake;
    }
    if (previous === 0 && !keepWarm.warm) {
      aiLogger.info('brain keep-warm: first member joined, waking brain', { members: count });
      const wake = wakeFleet({ roles: ['brain'], purpose: 'session' }).then((report) => {
        const brain = report.roles.find((r) => r.role === 'brain');
        keepWarm.warm = report.blocked === null && Boolean(brain?.workersMinSet || brain?.warmup?.ok);
        aiLogger.info('brain keep-warm: wake result', {
          ok: report.ok,
          blocked: report.blocked,
          reason: report.reason,
          workersMinSet: brain?.workersMinSet ?? false,
          warmupOk: brain?.warmup?.ok ?? false,
          warm: keepWarm.warm,
        });
        return report;
      }).catch((error: unknown) => {
        keepWarm.warm = false;
        aiLogger.error('brain keep-warm: wake failed', { error: (error as Error).message });
        throw error;
      });
      keepWarm.lastWake = wake;
      return wake;
    }
    return null;
  }

  // count === 0
  if (previous > 0 && !keepWarm.sleepTimer) {
    // FLEET-P1-012: Im Pod-Modus läuft nach der Karenz die Abschaltsequenz
    // (Snapshot → Pods terminieren); eigene Karenz AI_FLEET_AUTOSTOP_GRACE_MS.
    const podAutostop = fleetMode() === 'pods' && autostopEnabled();
    const graceMs = podAutostop ? autostopGraceMs() : brainKeepWarmGraceMs();
    aiLogger.info('brain keep-warm: last member left, sleep scheduled', { graceMs, podAutostop });
    const timer = setTimeout(() => {
      keepWarm.sleepTimer = null;
      if (keepWarm.members > 0) return;
      if (podAutostop) {
        void runFleetAutostop('presence-grace').then((report) => {
          if (report.ok && !report.aborted && !report.dryRun) keepWarm.warm = false;
          aiLogger.info('brain keep-warm: grace elapsed, pod autostop finished', {
            ok: report.ok,
            aborted: report.aborted,
            costLine: report.costLine,
            graceMs,
          });
        });
        return;
      }
      keepWarm.warm = false;
      void sleepFleet().then((report) => {
        aiLogger.info('brain keep-warm: grace elapsed, fleet asleep', { ok: report.ok, graceMs });
      });
    }, graceMs);
    (timer as { unref?: () => void }).unref?.();
    keepWarm.sleepTimer = timer;
  }
  return null;
}

/**
 * FLEET-P1-001: Plugin-Aktivität aus dem Realtime-Hub (Lock geholt oder Modus
 * nicht OFF). Der stemMONK startet RP5 stems; andere Plugins starten keinen Pod.
 * Läuft im Hintergrund, blockiert den Socket-Pfad nie.
 */
export function onPluginActivity(pluginId: string): Promise<PodTriggerReport> | null {
  const canonical = resolveCanonicalPluginId(String(pluginId ?? ''));
  const wake = onPluginStarted(canonical);
  if (wake) aiLogger.info('fleet pod trigger: plugin started', { pluginId, canonical });
  return wake;
}

/** Diagnose (Status-Routen/Tests): Zustand des Warmhaltens. */
export function brainKeepWarmStatus(): { members: number; warm: boolean; sleepScheduled: boolean; graceMs: number } {
  return {
    members: keepWarm.members,
    warm: keepWarm.warm,
    sleepScheduled: keepWarm.sleepTimer !== null,
    graceMs: autostopEnabled() ? autostopGraceMs() : brainKeepWarmGraceMs(),
  };
}

/** Nur für Tests: In-Flight-Guard und Visual-Timer zurücksetzen. */
export function __resetFleetWakeState(): void {
  inflightWake = null;
  for (const timer of visualSleepTimers.values()) clearTimeout(timer);
  visualSleepTimers = new Map();
  if (keepWarm.sleepTimer) clearTimeout(keepWarm.sleepTimer);
  keepWarm = { members: 0, warm: false, sleepTimer: null, lastWake: null };
  __resetPodStartTriggers();
  __resetFleetAutostop();
  __resetPodQueues();
  __resetPodUsage();
}
