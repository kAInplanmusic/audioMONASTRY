/**
 * audioMONASTRY · Health-Check der Pod-Rollen (TODO.md Abschnitt 4, 2.3)
 * =======================================================================
 * Prüft alle konfigurierten Pod-Rollen periodisch (`AI_POD_HEALTH_INTERVAL_S`,
 * erlaubt 30–60 s, Standard 45 s) über `GET /ready` und `GET /models`.
 *
 *   * Ausfall: nach `AI_POD_HEALTH_FAILURES` (1–5, Standard 2) Fehlschlägen in
 *     Folge wird die Rolle aus dem Router genommen (`isPodInRotation` → false;
 *     VastProvider meldet sich dann für diese Rolle nicht verfügbar).
 *   * Ersatz: der App-Server mietet NIE selbst (Key-Konzept 0.5: Miete nur im
 *     Lifecycle-Weg `scripts/gpu-pods.py`/`vast-pods.py`). Er fordert den Ersatz
 *     einmal je Ausfall über den Hook `requestReplacement` an (server.ts →
 *     bestehende Alarmzustellung).
 *     Flattert eine Rolle (Ausfall, Erholung, Ausfall), gilt eine Abkühlzeit von
 *     1 h seit der letzten Anforderung; danach wird ein noch bestehender Ausfall
 *     erneut gemeldet.
 *   * Wiederaufnahme: erst wenn `/ready` = 200 UND `/models` die erwarteten
 *     Modelle geladen meldet (ohne Erwartungsliste: mindestens ein geladenes
 *     Modell). Ein einzelnes erfolgreiches `/ready` reicht nicht.
 *
 * Kein Audio-Pfad: läuft im Hintergrund-Timer (unref), Token nur im Header,
 * Fehlermeldungen ohne URL/Token.
 */
import { aiLogger } from './aiLogger';
import { fleetMode, podBaseUrl, podToken, POD_ROLE_IDS, type PodRoleId } from './podRouting';
import { samplePodVram } from './podUsage';

export interface PodHealthDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  baseUrl?: (pod: PodRoleId) => string;
  token?: () => string;
  /** Erwartete geladene Modell-IDs je Rolle (null = mindestens ein geladenes Modell). */
  expectedModels?: (pod: PodRoleId) => readonly string[] | null;
  /** Ersatz anfordern (einmal je Ausfall). Mietet nicht selbst. */
  requestReplacement?: (pod: PodRoleId, info: { reason: string; failures: number }) => void | Promise<void>;
  /** Abruf-Rolle, die im Leerlauf gestoppt ist oder gerade startet (TODO 4.1): kein Ausfall, kein Ersatz. */
  standbyExpected?: (pod: PodRoleId) => boolean;
}

interface PodHealthEntry {
  inRotation: boolean;
  consecutiveFailures: number;
  lastCheckAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  removedAt: number | null;
  /** Herausgenommen, weil im Leerlauf gestoppt: startet mit dem nächsten Auftrag. */
  standby: boolean;
  /** Offene Anforderung des laufenden Ausfalls (der Lifecycle-Worker mietet darauf nach). */
  replacementRequestedAt: number | null;
  /** Letzte Anforderung überhaupt; überlebt die Erholung und trägt die Abkühlzeit. */
  lastReplacementAt: number | null;
}

const REPLACEMENT_COOLDOWN_MS = 60 * 60_000;

const entries = new Map<PodRoleId, PodHealthEntry>();
type PodHealthHooks = Pick<PodHealthDeps, 'requestReplacement' | 'expectedModels' | 'standbyExpected'>;
let hooks: PodHealthHooks = {};

function env(name: string): string {
  if (typeof process === 'undefined' || !process.env) return '';
  return (process.env[name] ?? '').trim();
}

function entry(pod: PodRoleId): PodHealthEntry {
  let e = entries.get(pod);
  if (!e) {
    e = { inRotation: true, consecutiveFailures: 0, lastCheckAt: null, lastOkAt: null, lastError: null, removedAt: null, standby: false, replacementRequestedAt: null, lastReplacementAt: null };
    entries.set(pod, e);
  }
  return e;
}

/** Intervall in ms: `AI_POD_HEALTH_INTERVAL_S` auf 30–60 s begrenzt, Standard 45 s. */
export function podHealthIntervalMs(): number {
  const raw = Number(env('AI_POD_HEALTH_INTERVAL_S'));
  if (!env('AI_POD_HEALTH_INTERVAL_S') || !Number.isFinite(raw)) return 45_000;
  return Math.min(60, Math.max(30, raw)) * 1000;
}

/** Fehlschläge in Folge bis zur Herausnahme (1–5, Standard 2). */
export function podHealthFailureThreshold(): number {
  const raw = Number(env('AI_POD_HEALTH_FAILURES'));
  if (!env('AI_POD_HEALTH_FAILURES') || !Number.isInteger(raw)) return 2;
  return Math.min(5, Math.max(1, raw));
}

/** Darf der Router diese Rolle nutzen? Unbekannt/nie geprüft = ja. */
export function isPodInRotation(pod: PodRoleId): boolean {
  return entries.get(pod)?.inRotation ?? true;
}

export function setPodHealthHooks(next: PodHealthHooks): void {
  hooks = { ...next };
}

/** Eine Rolle prüfen: `/ready` 200 und `/models` mit den erwarteten geladenen Modellen. */
export async function checkPodHealth(pod: PodRoleId, deps: PodHealthDeps = {}): Promise<{ ok: boolean; error: string | null }> {
  const base = (deps.baseUrl ?? podBaseUrl)(pod);
  const token = (deps.token ?? podToken)();
  if (!base || !token) return { ok: false, error: 'nicht konfiguriert' };
  const doFetch = deps.fetchImpl ?? fetch;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const ready = await doFetch(`${base}/ready`, { headers, signal: AbortSignal.timeout(10_000) });
    if (ready.status !== 200) return { ok: false, error: `/ready HTTP ${ready.status}` };
    const modelsResp = await doFetch(`${base}/models`, { headers, signal: AbortSignal.timeout(10_000) });
    if (!modelsResp.ok) return { ok: false, error: `/models HTTP ${modelsResp.status}` };
    const body = (await modelsResp.json()) as { models?: Array<{ id?: unknown; loaded?: unknown }> };
    const loaded = new Set((Array.isArray(body?.models) ? body.models : []).filter((m) => m?.loaded === true).map((m) => String(m.id)));
    // Der Visuals-Renderer hat kein KI-Modell (pod-fleet.json `visPod.models: []`): dort genügt /ready.
    // Sonst galt er immer als ausgefallen und wurde nach zwei Minuten neu gemietet (Nachweis-Lauf 2026-12-31).
    const expected = (deps.expectedModels ?? hooks.expectedModels)?.(pod) ?? (pod === 'vis' ? [] : null);
    if (expected ? expected.some((id) => !loaded.has(id)) : loaded.size === 0) {
      return { ok: false, error: '/models: erwartete Modelle nicht geladen' };
    }
    return { ok: true, error: null };
  } catch (error) {
    const name = (error as Error)?.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'nicht erreichbar';
    return { ok: false, error: name };
  }
}

export interface PodHealthTickReport {
  checked: PodRoleId[];
  removed: PodRoleId[];
  readmitted: PodRoleId[];
  replacementRequested: PodRoleId[];
}

function readmit(pod: PodRoleId, e: PodHealthEntry): void {
  Object.assign(e, { inRotation: true, removedAt: null, standby: false, replacementRequestedAt: null });
  aiLogger.info('pod health: role readmitted after /ready + /models', { pod });
}

/**
 * Prüft nur die herausgenommenen Rollen, damit ein fertig geladener Pod nach Sekunden
 * statt erst nach dem nächsten 30–60-s-Durchlauf wieder Aufträge bekommt (Miete
 * 2026-12-26). Zählt keine Fehlschläge und fordert keinen Ersatz an.
 */
export async function runPodRecoveryTick(deps: PodHealthDeps = {}): Promise<PodRoleId[]> {
  const readmitted: PodRoleId[] = [];
  await Promise.all([...entries].filter(([, e]) => !e.inRotation).map(async ([pod, e]) => {
    if (!(await checkPodHealth(pod, deps)).ok || e.inRotation) return;
    const at = (deps.now ?? Date.now)();
    Object.assign(e, { consecutiveFailures: 0, lastCheckAt: at, lastOkAt: at, lastError: null });
    readmit(pod, e);
    readmitted.push(pod);
  }));
  return readmitted;
}

/** Ein Prüfdurchlauf über alle konfigurierten Rollen. */
export async function runPodHealthTick(deps: PodHealthDeps = {}): Promise<PodHealthTickReport> {
  const now = deps.now ?? Date.now;
  const report: PodHealthTickReport = { checked: [], removed: [], readmitted: [], replacementRequested: [] };
  const threshold = podHealthFailureThreshold();
  const base = deps.baseUrl ?? podBaseUrl;
  await Promise.all(POD_ROLE_IDS.filter((pod) => Boolean(base(pod))).map(async (pod) => {
    report.checked.push(pod);
    const result = await checkPodHealth(pod, deps);
    const e = entry(pod);
    e.lastCheckAt = now();
    if (result.ok) {
      e.consecutiveFailures = 0;
      e.lastOkAt = e.lastCheckAt;
      e.lastError = null;
      if (!e.inRotation) {
        readmit(pod, e);
        report.readmitted.push(pod);
      }
      return;
    }
    e.consecutiveFailures += 1;
    e.lastError = result.error;
    if (e.inRotation && e.consecutiveFailures >= threshold) {
      Object.assign(e, { inRotation: false, removedAt: e.lastCheckAt });
      report.removed.push(pod);
      aiLogger.warn('pod health: role removed from router', { pod, failures: e.consecutiveFailures, error: result.error });
    }
    e.standby = !e.inRotation && Boolean((deps.standbyExpected ?? hooks.standbyExpected)?.(pod));
    const cooling = e.lastReplacementAt !== null && e.lastCheckAt - e.lastReplacementAt < REPLACEMENT_COOLDOWN_MS;
    if (!e.inRotation && !e.standby && e.replacementRequestedAt === null && !cooling) {
      e.replacementRequestedAt = e.lastReplacementAt = e.lastCheckAt;
      report.replacementRequested.push(pod);
      const request = deps.requestReplacement ?? hooks.requestReplacement;
      try {
        await request?.(pod, { reason: result.error ?? 'unbekannt', failures: e.consecutiveFailures });
      } catch (error) {
        aiLogger.warn('pod health: replacement request failed', { pod, error: (error as Error).message });
      }
    }
  }));
  return report;
}

/** VRAM der zuletzt gesunden Rollen lesen (TODO 4.5) – nach dem Health-Check, nie Teil seines Ergebnisses. */
export async function sampleHealthyPods(report: PodHealthTickReport, deps: PodHealthDeps = {}): Promise<void> {
  const token = (deps.token ?? podToken)();
  await Promise.all(report.checked
    .filter((pod) => entries.get(pod)?.inRotation && entries.get(pod)?.lastError === null)
    .map((pod) => samplePodVram(pod, (deps.baseUrl ?? podBaseUrl)(pod), token, deps.fetchImpl, deps.now)));
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let recoveryTimer: ReturnType<typeof setInterval> | null = null;
const RECOVERY_INTERVAL_MS = 5_000;

/** Startet den periodischen Check (nur im Pod-Modus); liefert eine Stopp-Funktion. */
export function startPodHealthMonitor(deps: PodHealthDeps = {}): () => void {
  if (timer || fleetMode() !== 'pods') return () => undefined;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    void runPodHealthTick(deps).then((report) => sampleHealthyPods(report, deps)).finally(() => { running = false; });
  }, podHealthIntervalMs());
  (timer as { unref?: () => void }).unref?.();
  let recovering = false;
  recoveryTimer = setInterval(() => {
    if (running || recovering) return;
    recovering = true;
    void runPodRecoveryTick(deps).finally(() => { recovering = false; });
  }, RECOVERY_INTERVAL_MS);
  (recoveryTimer as { unref?: () => void }).unref?.();
  return () => {
    if (timer) clearInterval(timer);
    if (recoveryTimer) clearInterval(recoveryTimer);
    timer = null;
    recoveryTimer = null;
  };
}

export function podHealthStatus(): Record<string, unknown> {
  return {
    intervalMs: podHealthIntervalMs(),
    failureThreshold: podHealthFailureThreshold(),
    roles: Object.fromEntries([...entries].map(([pod, e]) => [pod, { ...e }])),
  };
}

/** Nur für Tests. */
export function __resetPodHealth(): void {
  entries.clear();
  hooks = {};
  if (timer) clearInterval(timer);
  if (recoveryTimer) clearInterval(recoveryTimer);
  timer = null;
  recoveryTimer = null;
  running = false;
}
