/**
 * Startknopf der KI-Karten (Betreiber 2026-12-31).
 *
 * Die App mietet nichts und kennt keinen Vast-Schlüssel: Sie merkt sich nur den Wunsch
 * „starten“ oder „ausschalten“. Der Lifecycle-Worker auf edge-1 liest ihn mit
 * `/api/ai/fleet/status`, führt ihn aus und meldet den Stand signiert zurück
 * (`POST /api/ai/fleet/power-report`). Nichts wird gespeichert: nach einem Neustart
 * steht hier `unknown`, bis der Worker den wirklichen Stand meldet.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FleetPowerPhase, FleetPowerView } from '../shared/fleetPower';

/** Der Worker fragt jede Minute; meldet er sich so lange nicht, läuft er nicht. */
const PICKUP_MS = 5 * 60_000;
const SILENCE_MS = 10 * 60_000;

const ReportSchema = z.object({
  id: z.string().max(40).nullable(),
  phase: z.enum(['starting', 'running', 'stopping', 'off', 'failed']),
  ready: z.number().int().min(0).max(8),
  total: z.number().int().min(0).max(8),
  message: z.string().max(200),
}).strict();

type Power = Omit<FleetPowerView, 'phase'> & { phase: FleetPowerPhase; id: string | null; action: 'start' | 'stop' | null; at: number; usable: number };
const initial = (): Power => ({ id: null, action: null, phase: 'unknown', ready: 0, total: 0, message: '', at: 0, usable: 0 });
let power = initial();

/** Aktueller Stand; ein Wunsch ohne Antwort des Wächters gilt nach einer Frist als gescheitert. */
export function fleetPowerStatus(nowMs: number = Date.now()): Power {
  const silent = nowMs - power.at;
  if (power.phase === 'requested' && silent > PICKUP_MS) {
    power = { ...power, phase: 'failed', message: 'Der Wächter auf edge-1 hat nicht geantwortet. Es wurde nichts ausgeführt.' };
  } else if ((power.phase === 'starting' || power.phase === 'stopping') && silent > SILENCE_MS) {
    return { ...power, message: 'Der Wächter meldet sich nicht mehr. Bitte bei Vast nachsehen, ob Karten laufen.' };
  }
  return { ...power };
}

/** Wunsch annehmen oder Klartext, warum nicht. Ausschalten geht immer, auch bei unklarem Stand. */
export function requestFleetPower(action: 'start' | 'stop', nowMs: number = Date.now()): string | null {
  const { phase } = fleetPowerStatus(nowMs);
  if (action === 'start' && phase === 'unknown') return 'Der Wächter hat sich noch nicht gemeldet. Bitte in einer Minute erneut versuchen.';
  if (action === 'start' && phase !== 'off' && phase !== 'failed') return 'Die KI-Karten laufen schon oder werden gerade geschaltet.';
  if (action === 'stop' && phase === 'requested' && power.action === 'stop') return null;
  power = { id: randomUUID(), action, phase: 'requested', ready: 0, total: 0, message: '', at: nowMs, usable: 0 };
  return null;
}

export type FleetPowerReport = { ok: false; error: string } | { ok: true; applied: boolean; turnedOn: boolean; turnedOff: boolean; moreReady: boolean };

/** Geprüften Bericht des Workers übernehmen. Ein älterer Bericht überschreibt nie einen neueren Wunsch. */
export function applyFleetPowerReport(payload: string, nowMs: number = Date.now()): FleetPowerReport {
  let raw: unknown;
  try { raw = JSON.parse(payload); } catch { return { ok: false, error: 'payload ist kein JSON' }; }
  const parsed = ReportSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'ungültiger Bericht' };
  const report = parsed.data;
  if (power.phase === 'requested' && report.id !== power.id) return { ok: true, applied: false, turnedOn: false, turnedOff: false, moreReady: false };
  const { phase: before, usable } = power;
  // Fertige Karten sind schon während des Starts nutzbar (Betreiber 2026-12-31).
  const ready = report.phase === 'running' || report.phase === 'starting' ? report.ready : 0;
  power = { ...power, phase: report.phase, ready: report.ready, total: report.total, message: report.message, at: nowMs, usable: Math.max(ready, report.phase === 'starting' ? usable : 0) };
  return {
    ok: true, applied: true,
    // Nur der ausdrückliche Start schaltet die KI an; ein App-Neustart bei laufenden Karten nicht.
    // Nur einmal je Start, damit ein bewusstes „KI aus“ währenddessen gilt.
    turnedOn: ready > 0 && usable === 0 && (before === 'requested' || before === 'starting'),
    moreReady: before === 'starting' && ready > usable,
    turnedOff: (report.phase === 'off' || report.phase === 'failed') && !['off', 'failed', 'unknown'].includes(before),
  };
}

/** Nur für Tests. */
export function __resetFleetPower(): void {
  power = initial();
}
