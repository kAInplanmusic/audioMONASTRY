/**
 * audioMONASTRY · Startmodi der KI (TODO.md Abschnitt 4, S2-U)
 * ============================================================
 * Beim Serverstart wird einer von zwei Modi gewählt (`AI_START_MODE`):
 *
 *   `simulation` – "AI simulation": CPU-Fallback (aiGate `pseudo-gpu`). Ruft Vast
 *                  NIE auf (weder Guthabenprüfung noch Start) und zählt NIE als
 *                  bereit; der Flottenstatus meldet `degraded`.
 *   `on`         – "AI on": startet nur mit gültigem Vast-Schlüssel und Guthaben.
 *                  Die Prüfung ist fail-closed: fehlender Schlüssel, Fehler,
 *                  unlesbares oder zu niedriges Guthaben → AI bleibt aus.
 *
 * Ohne `AI_START_MODE` bleibt das bisherige Verhalten (Modus aus `AI_MODE`),
 * der Status meldet dann `startMode: null`.
 */
import { getAiOperatingMode, setAiOperatingMode } from '../aiGate';
import { gpuControlKey } from './gpuControl';
import { aiLogger } from './aiLogger';

export type AiStartMode = 'ai-simulation' | 'ai-on';
export type FleetHealth = 'ok' | 'degraded' | 'blocked' | 'off';

/** Ergebnis einer Guthabenabfrage (Vast: balance + credit in USD). */
export interface VastAccountCheck {
  creditUsd: number;
}

export interface AiStartDeps {
  /** Vast-Schlüssel (Default: VAST_API_KEY). */
  apiKey?: () => string;
  /** Guthaben lesen. Wird in "AI simulation" nie aufgerufen. */
  checkAccount?: (apiKey: string, signal?: AbortSignal) => Promise<VastAccountCheck>;
  /** Mindestguthaben in USD (Default: AI_MIN_VAST_CREDIT_USD oder 10). */
  minCreditUsd?: number;
  signal?: AbortSignal;
}

export interface AiStartStatus {
  startMode: AiStartMode | null;
  /** "AI on" freigegeben (Schlüssel + Guthaben geprüft). Simulation: immer false. */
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

/** Echte Vast-Abfrage (nur Laufzeit; Tests mocken `checkAccount`). */
async function fetchVastAccount(apiKey: string, signal?: AbortSignal): Promise<VastAccountCheck> {
  const resp = await fetch('https://console.vast.ai/api/v0/users/current/', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: signal ?? AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`Vast-Konto nicht lesbar (HTTP ${resp.status})`);
  const body = (await resp.json()) as { balance?: unknown; credit?: unknown };
  return { creditUsd: Number(body.balance ?? 0) + Number(body.credit ?? 0) };
}

let status: AiStartStatus = initialStatus();

function initialStatus(): AiStartStatus {
  return { startMode: null, aiOnVerified: false, countsAsGpuReady: false, health: 'off', checkedAt: null, creditUsd: null, message: 'kein Startmodus gewählt (AI_START_MODE leer)' };
}

/**
 * Setzt den Startmodus. "AI simulation" kehrt sofort zurück und berührt Vast
 * nicht; "AI on" prüft Schlüssel und Guthaben fail-closed.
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
    setAiOperatingMode('off', { source: 'start-mode' });
    status = { startMode: mode, aiOnVerified: false, countsAsGpuReady: false, health: 'blocked', checkedAt: Date.now(), creditUsd, message };
    aiLogger.warn('ai start mode blocked', { message });
    return status;
  };

  const key = (deps.apiKey ?? gpuControlKey)();
  if (!key) return fail('AI on gesperrt: Vast-Schlüssel fehlt (VAST_API_KEY).');
  const minCredit = deps.minCreditUsd ?? defaultMinCreditUsd();
  let account: VastAccountCheck;
  try {
    account = await (deps.checkAccount ?? fetchVastAccount)(key, deps.signal);
  } catch (error) {
    return fail(`AI on gesperrt: Guthabenprüfung fehlgeschlagen (${(error as Error).message}).`);
  }
  const credit = Number(account?.creditUsd);
  if (!Number.isFinite(credit)) return fail('AI on gesperrt: Guthaben nicht lesbar.');
  if (credit < minCredit) return fail(`AI on gesperrt: Guthaben ${credit.toFixed(2)} $ unter Mindestguthaben ${minCredit.toFixed(2)} $.`, credit);

  setAiOperatingMode('on-no-visuals', { source: 'start-mode' });
  status = {
    startMode: mode, aiOnVerified: true, countsAsGpuReady: false, health: 'ok',
    checkedAt: Date.now(), creditUsd: credit,
    message: `AI on: Schlüssel und Guthaben (${credit.toFixed(2)} $) geprüft; GPU-Bereitschaft meldet jede Rolle einzeln.`,
  };
  return status;
}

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
  if (mode === 'pseudo-gpu') return 'degraded';
  if (mode === 'off') return status.health === 'blocked' ? 'blocked' : 'off';
  return 'ok';
}

/** Aktueller Startmodus-Status (ohne Netzwerk). */
export function aiStartModeStatus(): AiStartStatus {
  const health = fleetHealth();
  const simulation = getAiOperatingMode() === 'pseudo-gpu';
  return { ...status, health, countsAsGpuReady: simulation ? false : status.countsAsGpuReady };
}

/** Nur für Tests. */
export function __resetAiStartMode(): void {
  status = initialStatus();
}
