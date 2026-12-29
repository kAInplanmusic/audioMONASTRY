/**
 * audioMONASTRY · Upstream-Fehler an den Client (DA-2026-10-17-014)
 * ================================================================
 * Vorher ging der Body des internen AI-Runtimes ungefiltert in die Antwort:
 *   `AI-Runtime ${model} HTTP ${resp.status}: ${detail.slice(0, 300)}`
 * Damit sahen Browser Stacktraces, interne Hostnamen und Modell-/Pfadangaben.
 *
 * Regel hier:
 *   - der Client bekommt eine GENERISCHE Meldung, einen stabilen Code und eine
 *     Correlation-ID (damit Support/Log zusammengefuehrt werden koennen),
 *   - die Ursache (Status, Body-Auszug, Fehlertext) wird NUR serverseitig
 *     geloggt.
 */
import type { Response } from 'express';

/** Fehler mit internem Detail; `message` ist bewusst NICHT client-tauglich. */
export class UpstreamError extends Error {
  constructor(
    /** stabiler Code, z. B. `UPSTREAM_HTTP`, `NO_AUDIO`, `TIMEOUT` */
    readonly code: string,
    message: string,
    /** Detail fuer das Server-Log (Body-Auszug, Host, Modell …). */
    readonly internalDetail?: string,
    /** HTTP-Status des Upstreams, falls vorhanden. */
    readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** Kein Pod fuer diese Aufgabe erreichbar (nicht gestartet oder vom Health-Check herausgenommen). */
export const POD_UNAVAILABLE = 'POD_UNAVAILABLE';
export const POD_UNAVAILABLE_MESSAGE = 'KI-Server für diese Aufgabe ist nicht erreichbar.';

/** „KI aus“ ist kein Ausfall: der Client zeigt dafür einen eigenen Text (`friendlyAiError`). */
export const AI_DISABLED = 'AI_DISABLED';
export const AI_DISABLED_MESSAGE = 'KI ist ausgeschaltet.';

function isAiSwitchedOff(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === AI_DISABLED || code === 'POD_WAKE_AI_OFF';
}

export function isPodUnavailable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === POD_UNAVAILABLE || code === 'NO_PROVIDER';
}

/** Auftrag lief gegen einen Pod, der weg ist: Verbindung gescheitert, aus der Rotation oder nicht bereit geworden. */
export function isPodUnreachable(err: unknown): boolean {
  if (isPodUnavailable(err)) return true;
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  return code === 'POD_OUT_OF_ROTATION' || code === 'POD_NOT_CONFIGURED' || message === 'fetch failed'
    || String(message ?? '').startsWith('circuit breaker open');
}

/** Kurzer Grund für den Client: ohne Antworttext des Anbieters und ohne interne Adressen (DA-2026-10-17-014). */
export function publicReason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err ?? '');
  return text.replace(/(HTTP \d{3})[\s\S]*/, '$1').replace(/\b[a-z]+:\/\/\S+/gi, '[Adresse]').slice(0, 160);
}

let correlationSeq = 0;

/** Kurze, nicht erratbare Correlation-ID fuer Client + Log. */
export function newCorrelationId(prefix = 'ai'): string {
  correlationSeq = (correlationSeq + 1) % 1_000_000;
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${stamp}-${correlationSeq.toString(36)}-${rand}`;
}

/** Schneidet einen Upstream-Body fuer das Log (nie fuer den Client). */
function logDetail(err: unknown, max = 300): string {
  if (err instanceof UpstreamError) {
    return String(err.internalDetail ?? err.message ?? '').slice(0, max);
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  return message.slice(0, max);
}

export interface UpstreamFailure {
  /** generische Meldung, z. B. `tts fehlgeschlagen` */
  error: string;
  code: string;
  correlationId: string;
}

/**
 * Loggt die Ursache serverseitig vollstaendig und liefert die Client-Nutzlast.
 * Bewusst ein reines Datenobjekt: der Aufrufer entscheidet ueber den Status.
 */
export function upstreamFailure(label: string, err: unknown): UpstreamFailure {
  const correlationId = newCorrelationId();
  const unavailable = isPodUnavailable(err);
  const disabled = isAiSwitchedOff(err);
  const code = disabled ? AI_DISABLED : unavailable ? POD_UNAVAILABLE : err instanceof UpstreamError ? err.code : 'UPSTREAM_FAILED';
  const status = err instanceof UpstreamError && err.upstreamStatus ? ` status=${err.upstreamStatus}` : '';
  console.error(`[ai] ${label} fehlgeschlagen (${correlationId}) code=${code}${status}: ${logDetail(err)}`);
  return { error: disabled ? AI_DISABLED_MESSAGE : unavailable ? POD_UNAVAILABLE_MESSAGE : `${label} fehlgeschlagen`, code, correlationId };
}

/**
 * Antwortet mit 502 (fehlender Pod oder „KI aus“: 503) und der generischen Nutzlast. Der `detail`-Block der alten
 * Routen entfaellt ersatzlos (DA-2026-10-17-014).
 */
export function sendUpstreamFailure(res: Response, label: string, err: unknown): void {
  const payload = upstreamFailure(label, err);
  res.status(payload.code === POD_UNAVAILABLE || payload.code === AI_DISABLED ? 503 : 502).json(payload);
}
