/**
 * audioMONASTRY · Auslastung, Kosten und VRAM je Pod-Rolle (TODO 4.5)
 * ====================================================================
 * Kosten je Auftrag = gemessene Laufzeit am Pod × gebuchter Stundenpreis der Rolle
 * (`VAST_POD_EUR_PER_HOUR_<ROLLE>`, vom Lifecycle-Worker gemeldet). Fehlt der Preis, ist
 * der Betrag `null` („unbekannt“) – nie eine Schätzung. Die festen Beträge im
 * `CostTracker` bleiben, was sie sind: Schätzwerte für die Budgetprüfung VOR dem Auftrag.
 *
 * Je Rolle zählt die belegte Zeit (mindestens ein Auftrag läuft) nur einmal, auch wenn
 * mehrere Aufträge parallel laufen; die Summe je Rolle ist deshalb höchstens der
 * tatsächliche Mietpreis dieser Zeit, die Beträge einzelner Aufträge dürfen sich überlappen.
 *
 * VRAM kommt aus dem vorhandenen Pod-Weg `/vram/report` (kurzes Messfenster in einem
 * eigenen Thread des Pods, blockiert keinen Auftrag), ebenso die GPU-Rechenlast in Prozent
 * (`nvidia-smi`). Die App fragt nur ihre Pods, nie das Vast-Konto.
 */
import { envNumber } from '../../../config/aiInfrastructure';
import { POD_ROLE_IDS, type PodRoleId } from './podRouting';

/** VRAM-Messfenster im Pod; kürzer als der kleinste Health-Takt (30 s). */
const VRAM_WINDOW_S = 20;
const VRAM_INTERVAL_S = 5;
const RECENT_JOBS = 50;

export interface PodJobUsage {
  pod: PodRoleId;
  /** `task:modell` wie in der Warteschlange. */
  label: string;
  outcome: 'ok' | 'failed';
  durationMs: number;
  /** null = kein Preis gebucht/gemeldet. */
  eurPerHour: number | null;
  costEur: number | null;
  finishedAt: number;
}

export interface PodVramSample {
  usedMb: number;
  totalMb: number;
  /** Spitze im letzten Messfenster (null = noch kein abgeschlossenes Fenster). */
  peakMb: number | null;
  /** Mittlere GPU-Rechenlast im letzten Messfenster in Prozent (null = nicht gemessen; 0 = frei). */
  gpuLoadPercent: number | null;
  sampledAt: number;
}

interface RoleUsage {
  running: number;
  accruedAt: number;
  jobs: Record<PodJobUsage['outcome'], number>;
  /** Aufträge ohne bekannten Preis. */
  jobsWithoutPrice: number;
  busyMs: number;
  busyMsWithoutPrice: number;
  costEur: number;
  vram: PodVramSample | null;
}

let usage = new Map<PodRoleId, RoleUsage>();
let recent: PodJobUsage[] = [];

function entry(pod: PodRoleId): RoleUsage {
  let e = usage.get(pod);
  if (!e) {
    e = { running: 0, accruedAt: 0, jobs: { ok: 0, failed: 0 }, jobsWithoutPrice: 0, busyMs: 0, busyMsWithoutPrice: 0, costEur: 0, vram: null };
    usage.set(pod, e);
  }
  return e;
}

/** Gebuchter Stundenpreis der Rolle; null = unbekannt. */
export function bookedPodEurPerHour(pod: PodRoleId): number | null {
  const rate = envNumber(`VAST_POD_EUR_PER_HOUR_${pod.toUpperCase().replace(/-/g, '_')}`, 0);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

const eur = (ms: number, eurPerHour: number): number => (ms / 3_600_000) * eurPerHour;

/** Belegte Zeit bis `now` aufsummieren (nur solange ein Auftrag läuft). */
function accrue(pod: PodRoleId, e: RoleUsage, now: number): void {
  if (e.running > 0) {
    const ms = Math.max(0, now - e.accruedAt);
    const rate = bookedPodEurPerHour(pod);
    e.busyMs += ms;
    if (rate === null) e.busyMsWithoutPrice += ms;
    else e.costEur += eur(ms, rate);
  }
  e.accruedAt = now;
}

/** Auftrag beginnt am Pod (nach der Warteschlange). Die Rückgabe genau einmal beim Ende rufen. */
export function startPodJob(pod: PodRoleId, label: string, now: () => number = Date.now): (outcome: PodJobUsage['outcome']) => void {
  const e = entry(pod);
  const startedAt = now();
  const eurPerHour = bookedPodEurPerHour(pod);
  accrue(pod, e, startedAt);
  e.running += 1;
  return (outcome) => {
    const finishedAt = now();
    accrue(pod, e, finishedAt);
    e.running -= 1;
    e.jobs[outcome] += 1;
    if (eurPerHour === null) e.jobsWithoutPrice += 1;
    const durationMs = Math.max(0, finishedAt - startedAt);
    recent.push({
      pod, label, outcome, durationMs, eurPerHour,
      costEur: eurPerHour === null ? null : Number(eur(durationMs, eurPerHour).toFixed(6)), finishedAt,
    });
    if (recent.length > RECENT_JOBS) recent = recent.slice(-RECENT_JOBS);
  };
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * VRAM einer Rolle lesen und das nächste Messfenster starten. Fehler lassen den letzten
 * Wert stehen (`sampledAt` zeigt sein Alter); ohne sichtbare GPU wird nichts eingetragen.
 */
export async function samplePodVram(pod: PodRoleId, base: string, token: string,
                                    fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<void> {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  try {
    const response = await fetchImpl(`${base}/vram/report`, { headers, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return;
    const body = (await response.json()) as { gpu?: Record<string, unknown>; load?: Record<string, unknown> } | null;
    const { gpuVisible, usedMb, totalMb } = body?.gpu ?? {};
    if (gpuVisible === true && positive(totalMb) && typeof usedMb === 'number' && usedMb >= 0) {
      const done = body?.load?.running === true ? undefined : body?.load;
      const peakMb = done?.peakMb;
      const load = done?.avgUtilizationPercent;
      const e = entry(pod);
      e.vram = { usedMb, totalMb, peakMb: positive(peakMb) ? peakMb : e.vram?.peakMb ?? null,
        gpuLoadPercent: typeof load === 'number' && load >= 0 && load <= 100 ? load : e.vram?.gpuLoadPercent ?? null, sampledAt: now() };
    }
    await fetchImpl(`${base}/vram/report`, {
      method: 'POST', headers, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ action: 'start', durationSeconds: VRAM_WINDOW_S, intervalSeconds: VRAM_INTERVAL_S, users: 1 }),
    });
  } catch {
    // Messung ist Beiwerk: den Ausfall einer Rolle meldet der Health-Check.
  }
}

export interface PodUsageStatus {
  pod: PodRoleId;
  running: number;
  jobs: RoleUsage['jobs'];
  jobsWithoutPrice: number;
  busyMs: number;
  eurPerHour: number | null;
  /** Kosten der belegten Zeit mit bekanntem Preis; null = noch kein Betrag bekannt. */
  busyCostEur: number | null;
  vram: PodVramSample | null;
}

/** Stand je Rolle (kein Netzwerk). */
export function podUsageStatus(now: number = Date.now()): { roles: PodUsageStatus[]; recentJobs: PodJobUsage[] } {
  return {
    roles: POD_ROLE_IDS.map((pod) => {
      const e = entry(pod);
      accrue(pod, e, now);
      return {
        pod, running: e.running, jobs: { ...e.jobs }, jobsWithoutPrice: e.jobsWithoutPrice, busyMs: e.busyMs,
        eurPerHour: bookedPodEurPerHour(pod),
        busyCostEur: e.busyMs > e.busyMsWithoutPrice ? Number(e.costEur.toFixed(6)) : null,
        vram: e.vram ? { ...e.vram } : null,
      };
    }),
    recentJobs: recent.map((job) => ({ ...job })),
  };
}

/** Prometheus-Zeilen für `/api/metrics`. Unbekannte Werte fehlen, statt als 0 zu erscheinen. */
export function podUsageMetricLines(now: number = Date.now()): string[] {
  const { roles } = podUsageStatus(now);
  const lines: string[] = [];
  const series = (name: string, type: 'counter' | 'gauge', help: string, rows: Array<[string, number | null]>) => {
    const known = rows.filter((row): row is [string, number] => row[1] !== null);
    if (known.length === 0) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...known.map(([labels, value]) => `${name}{${labels}} ${value}`));
  };
  const each = (value: (r: PodUsageStatus) => number | null) => roles.map((r): [string, number | null] => [`role="${r.pod}"`, value(r)]);
  series('audiomonastry_ai_pod_jobs_total', 'counter', 'Beendete Pod-Auftraege je Rolle und Ausgang.',
    roles.flatMap((r) => (['ok', 'failed'] as const).map((o): [string, number] => [`role="${r.pod}",outcome="${o}"`, r.jobs[o]])));
  series('audiomonastry_ai_pod_jobs_without_price_total', 'counter', 'Pod-Auftraege ohne bekannten Stundenpreis (Kosten unbekannt).', each((r) => r.jobsWithoutPrice));
  series('audiomonastry_ai_pod_busy_seconds_total', 'counter', 'Zeit, in der mindestens ein Auftrag auf der Rolle lief.', each((r) => r.busyMs / 1000));
  series('audiomonastry_ai_pod_busy_cost_eur_total', 'counter', 'Belegte Zeit mal gebuchter Stundenpreis (EUR), nur bei bekanntem Preis.', each((r) => r.busyCostEur));
  series('audiomonastry_ai_pod_eur_per_hour', 'gauge', 'Gebuchter Stundenpreis je Rolle (EUR).', each((r) => r.eurPerHour));
  series('audiomonastry_ai_pod_vram_used_megabytes', 'gauge', 'Belegter GPU-Speicher je Rolle (letzte Messung).', each((r) => r.vram?.usedMb ?? null));
  series('audiomonastry_ai_pod_vram_peak_megabytes', 'gauge', 'GPU-Speicherspitze im letzten Messfenster je Rolle.', each((r) => r.vram?.peakMb ?? null));
  series('audiomonastry_ai_pod_vram_total_megabytes', 'gauge', 'GPU-Speicher der Karte je Rolle.', each((r) => r.vram?.totalMb ?? null));
  series('audiomonastry_ai_pod_gpu_load_percent', 'gauge', 'Mittlere GPU-Rechenlast im letzten Messfenster je Rolle.', each((r) => r.vram?.gpuLoadPercent ?? null));
  series('audiomonastry_ai_pod_vram_sampled_timestamp_seconds', 'gauge', 'Zeitpunkt der letzten GPU-Speichermessung (Unix).', each((r) => (r.vram ? Math.round(r.vram.sampledAt / 1000) : null)));
  return lines;
}

/** Nur für Tests. */
export function __resetPodUsage(): void {
  usage = new Map();
  recent = [];
}
