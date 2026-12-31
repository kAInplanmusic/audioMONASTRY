/**
 * audioMONASTRY · Startmodi der KI (TODO.md Abschnitt 4, S2-U)
 * ============================================================
 * Beim Serverstart wird einer von zwei Modi gewählt (`AI_START_MODE`):
 *
 *   `simulation` – "AI simulation": CPU-Fallback (aiGate `pseudo-gpu`). Ruft Vast
 *                  NIE auf (weder Guthabenprüfung noch Start) und zählt NIE als
 *                  bereit; der Flottenstatus meldet `degraded`.
 *   `on`         – "AI on": startet nur mit ausreichendem Vast-Guthaben.
 *                  Betreiber 2026-12-16: Die App hält keinen Vast-Schlüssel und
 *                  fragt Vast nie selbst. Das Guthaben meldet der Lifecycle-Worker
 *                  (`POST /api/ai/fleet/worker-report`, `noteWorkerCredit`).
 *                  Fail-closed: kein oder veralteter Bericht (älter als
 *                  `AI_WORKER_CREDIT_MAX_AGE_MS`, Default 10 min), unlesbares
 *                  oder zu niedriges Guthaben → lokaler Ersatz statt Vast. Trifft der erste
 *                  gültige Bericht nach einem so gesperrten Start ein, wird der
 *                  Startmodus einmal erneut angewandt.
 *
 * Ohne `AI_START_MODE` bleibt das bisherige Verhalten (Modus aus `AI_MODE`),
 * der Status meldet dann `startMode: null`.
 */
import { getAiOperatingMode, setAiOperatingMode, type AiOperatingMode } from '../aiGate';
import { aiLogger } from './aiLogger';

export type AiStartMode = 'ai-simulation' | 'ai-on';
export type FleetHealth = 'ok' | 'degraded' | 'blocked' | 'off';

/** Ergebnis einer Guthabenabfrage (Vast: balance + credit in USD). */
interface VastAccountCheck {
  creditUsd: number;
}

export interface AiStartDeps {
  /** Guthaben lesen (Default: letzter Worker-Bericht). Wird in "AI simulation" nie aufgerufen. */
  checkAccount?: (signal?: AbortSignal) => Promise<VastAccountCheck>;
  /** Mindestguthaben in USD (Default: AI_MIN_VAST_CREDIT_USD oder 10). */
  minCreditUsd?: number;
  signal?: AbortSignal;
}

export interface AiStartStatus {
  startMode: AiStartMode | null;
  /** "AI on" freigegeben (Guthaben laut Worker geprüft). Simulation: immer false. */
  aiOnVerified: boolean;
  /** Zählt der Zustand als GPU-bereit? Simulation: nie. */
  countsAsGpuReady: boolean;
  health: FleetHealth;
  checkedAt: number | null;
  creditUsd: number | null;
  message: string;
}

function env(name: string): string {
  if (typeof process === 'undefined' || !process.env) return '';
  return (process.env[name] ?? '').trim();
}

/** Liest `AI_START_MODE` (simulation | on); unbekannt/leer = null. */
export function parseAiStartMode(raw: string | null | undefined): AiStartMode | null {
  const value = String(raw ?? '').trim().toLowerCase();
  if (['simulation', 'ai-simulation', 'sim', 'pseudo-gpu'].includes(value)) return 'ai-simulation';
  if (['on', 'ai-on', 'gpu'].includes(value)) return 'ai-on';
  return null;
}

function defaultMinCreditUsd(): number {
  const raw = Number(env('AI_MIN_VAST_CREDIT_USD'));
  return Number.isFinite(raw) && raw > 0 ? raw : 10;
}

const DEFAULT_WORKER_CREDIT_MAX_AGE_MS = 10 * 60 * 1000;
let workerCredit: { creditUsd: number; at: number } | null = null;
/** Startmodus "AI on" wartet auf den ersten gültigen Worker-Bericht (jede manuelle Umschaltung löscht das). */
let awaitingWorkerCredit = false;

function workerCreditMaxAgeMs(): number {
  const raw = Number(env('AI_WORKER_CREDIT_MAX_AGE_MS'));
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WORKER_CREDIT_MAX_AGE_MS;
}

/** Letzter Guthabenbericht des Lifecycle-Workers (kein Netzaufruf, fail-closed). */
async function workerReportedAccount(): Promise<VastAccountCheck> {
  if (!workerCredit) throw new Error('kein Guthabenbericht des Lifecycle-Workers');
  const age = Date.now() - workerCredit.at;
  if (age > workerCreditMaxAgeMs()) throw new Error(`Guthabenbericht des Lifecycle-Workers veraltet (${Math.round(age / 1000)} s)`);
  return { creditUsd: workerCredit.creditUsd };
}

let status: AiStartStatus = initialStatus();

function initialStatus(): AiStartStatus {
  return { startMode: null, aiOnVerified: false, countsAsGpuReady: false, health: 'off', checkedAt: null, creditUsd: null, message: 'kein Startmodus gewählt (AI_START_MODE leer)' };
}

/**
 * Setzt den Startmodus. "AI simulation" kehrt sofort zurück; "AI on" prüft das
 * vom Worker gemeldete Guthaben fail-closed. Die App ruft Vast in keinem Fall auf.
 */
export async function applyAiStartMode(mode: AiStartMode, deps: AiStartDeps = {}): Promise<AiStartStatus> {
  if (mode === 'ai-simulation') {
    setAiOperatingMode('pseudo-gpu', { source: 'start-mode' });
    status = {
      startMode: mode, aiOnVerified: false, countsAsGpuReady: false, health: 'degraded',
      checkedAt: Date.now(), creditUsd: null,
      message: 'AI simulation: CPU-Fallback, keine GPU, kein Vast-Aufruf – zählt nicht als bereit.',
    };
    return status;
  }

  const fail = (message: string, creditUsd: number | null = null): AiStartStatus => {
    // Betreiber 2026-12-29: ohne bezahlte KI läuft der lokale Ersatz; Vast bleibt gesperrt.
    setAiOperatingMode('pseudo-gpu', { source: 'start-mode' });
    status = { startMode: mode, aiOnVerified: false, countsAsGpuReady: false, health: 'blocked', checkedAt: Date.now(), creditUsd, message };
    aiLogger.warn('ai start mode blocked', { message });
    return status;
  };

  const check = await checkKeyAndCredit(deps);
  awaitingWorkerCredit = !check.ok && check.creditUsd === null && /Lifecycle-Workers/.test(check.message);
  if (!check.ok) return fail(check.message, check.creditUsd);

  setAiOperatingMode('on-no-visuals', { source: 'start-mode' });
  status = verifiedStatus(check.creditUsd);
  return status;
}

type CreditCheck = { ok: true; creditUsd: number } | { ok: false; message: string; creditUsd: number | null };

/** Gemeinsame Prüfung für Serverstart und spätere Umschaltung: Mindestguthaben (Worker-Bericht), fail-closed. */
async function checkKeyAndCredit(deps: AiStartDeps): Promise<CreditCheck> {
  const minCredit = deps.minCreditUsd ?? defaultMinCreditUsd();
  let account: VastAccountCheck;
  try {
    account = await (deps.checkAccount ?? workerReportedAccount)(deps.signal);
  } catch (error) {
    return { ok: false, creditUsd: null, message: `AI on gesperrt: Guthabenprüfung fehlgeschlagen (${(error as Error).message}).` };
  }
  const credit = Number(account?.creditUsd);
  if (!Number.isFinite(credit)) return { ok: false, creditUsd: null, message: 'AI on gesperrt: Guthaben nicht lesbar.' };
  if (credit < minCredit) {
    return { ok: false, creditUsd: credit, message: `AI on gesperrt: Guthaben ${credit.toFixed(2)} $ unter Mindestguthaben ${minCredit.toFixed(2)} $.` };
  }
  return { ok: true, creditUsd: credit };
}

function verifiedStatus(credit: number): AiStartStatus {
  return {
    startMode: 'ai-on', aiOnVerified: true, countsAsGpuReady: false, health: 'ok',
    checkedAt: Date.now(), creditUsd: credit,
    message: `AI on: Guthaben (${credit.toFixed(2)} $, Worker-Bericht) geprüft; GPU-Bereitschaft meldet jede Rolle einzeln.`,
  };
}

const AI_ON_MODES: ReadonlySet<AiOperatingMode> = new Set(['on-no-visuals', 'on-with-visuals']);

export type AiOnSwitchCheck = { allowed: true; checked: boolean } | { allowed: false; message: string };

/**
 * Spätere Umschaltung auf „AI on“ (`POST /api/ai/mode`): dieselbe Prüfung wie
 * beim Start, sobald ein Startmodus aktiv ist (`AI_START_MODE` gesetzt oder
 * angewandt). Geprüft wird nur der Übergang aus einem Nicht-AI-on-Modus (aus
 * oder CPU-Fallback). Bei Ablehnung bleibt der bisherige Modus unverändert.
 */
export async function verifyAiOnSwitch(target: AiOperatingMode, deps: AiStartDeps = {}): Promise<AiOnSwitchCheck> {
  awaitingWorkerCredit = false; // manuelle Umschaltung: kein späteres automatisches Einschalten
  if (!AI_ON_MODES.has(target) || AI_ON_MODES.has(getAiOperatingMode())) return { allowed: true, checked: false };
  if (status.startMode === null && parseAiStartMode(env('AI_START_MODE')) === null) return { allowed: true, checked: false };
  const check = await checkKeyAndCredit(deps);
  if (!check.ok) {
    status = { ...status, aiOnVerified: false, checkedAt: Date.now(), creditUsd: check.creditUsd, message: check.message };
    aiLogger.warn('ai on switch refused', { message: check.message });
    return { allowed: false, message: check.message };
  }
  status = verifiedStatus(check.creditUsd);
  return { allowed: true, checked: true };
}

/** Bezahlter Einzelstart außerhalb von „AI on“ (Visuals bei „KI aus“): dieselbe Guthabenprüfung. */
export async function verifyPaidStart(deps: AiStartDeps = {}): Promise<{ allowed: true } | { allowed: false; message: string }> {
  if (status.startMode === null && parseAiStartMode(env('AI_START_MODE')) === null) return { allowed: true };
  const check = await checkKeyAndCredit(deps);
  return check.ok ? { allowed: true } : { allowed: false, message: check.message.replace(/^AI on/, 'Visuals-Pod') };
}

/** Unter diesem Guthaben lohnt kein Start der Flotte: der Kaltstart kostet schon gut 1 $, danach laufen rund 6 € je Stunde. */
const FLEET_START_MIN_CREDIT_USD = 5;

/** Startknopf der KI-Karten: verlangt immer einen frischen Guthabenbericht des Wächters. */
export async function verifyFleetStart(deps: AiStartDeps = {}): Promise<{ allowed: true } | { allowed: false; message: string }> {
  const check = await checkKeyAndCredit({ minCreditUsd: FLEET_START_MIN_CREDIT_USD, ...deps });
  return check.ok ? { allowed: true } : { allowed: false, message: check.message.replace(/^AI on gesperrt/, 'Start nicht möglich') };
}

/** Zuletzt gemeldetes Guthaben für die Anzeige (null = noch kein Bericht). */
export const reportedCreditUsd = (): number | null => workerCredit?.creditUsd ?? null;

/** Serverstart: liest `AI_START_MODE`; ohne Angabe bleibt alles wie bisher. */
export async function initAiStartModeFromEnv(deps: AiStartDeps = {}): Promise<AiStartStatus> {
  const mode = parseAiStartMode(env('AI_START_MODE'));
  if (!mode) return aiStartModeStatus();
  return applyAiStartMode(mode, deps);
}

/**
 * Gesundheitszustand für den App-Fleet-Status. Der CPU-Fallback (`pseudo-gpu`)
 * ist immer `degraded` und nie ein GPU-Erfolg – unabhängig davon, wie er
 * eingeschaltet wurde.
 */
export function fleetHealth(): FleetHealth {
  const mode = getAiOperatingMode();
  if (mode === 'pseudo-gpu') return status.startMode === 'ai-on' && status.health === 'blocked' ? 'blocked' : 'degraded';
  if (mode === 'off') return status.health === 'blocked' ? 'blocked' : 'off';
  return 'ok';
}

/** Aktueller Startmodus-Status (ohne Netzwerk). */
export function aiStartModeStatus(): AiStartStatus {
  const health = fleetHealth();
  const simulation = getAiOperatingMode() === 'pseudo-gpu';
  return { ...status, health, countsAsGpuReady: simulation ? false : status.countsAsGpuReady };
}

/**
 * Guthabenbericht des Lifecycle-Workers (`POST /api/ai/fleet/worker-report`).
 * Ungültige Werte werden verworfen. War "AI on" beim Start mangels Bericht
 * gesperrt, wird der Startmodus jetzt einmal erneut angewandt.
 */
export async function noteWorkerCredit(creditUsd: number, atMs: number = Date.now()): Promise<boolean> {
  if (typeof creditUsd !== 'number' || !Number.isFinite(creditUsd) || creditUsd < 0) return false;
  workerCredit = { creditUsd, at: atMs };
  if (awaitingWorkerCredit && status.startMode === 'ai-on' && getAiOperatingMode() === 'pseudo-gpu') {
    awaitingWorkerCredit = false;
    await applyAiStartMode('ai-on');
  }
  return true;
}

/** Nur für Tests. */
export function __resetAiStartMode(): void {
  status = initialStatus();
  workerCredit = null;
  awaitingWorkerCredit = false;
}
