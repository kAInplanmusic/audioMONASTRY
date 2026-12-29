/**
 * TODO 3.5 / AGENTS.md #8: EINE Quelle für den Master-Limiter des Backend-Main.
 *
 * Backend-Main (`server/backendMainProcessors.ts`) ist die maßgebliche Kette.
 * Der Browser-Monitor (`V2MonitorGraph`) bildet sie mit derselben
 * `MasteringDynamics`-Konfiguration nach. Beide lesen Defaults, Settings-Auswertung
 * und Parametrierung nur von hier – keine zweite Zahlenliste.
 *
 * Settings-Pfad: masterMONK-Session-Settings `backendMain.limiter`
 * (`{ active, ceilingDb, releaseSec, truePeak }`). Attack und Release der Kompressorstufe kommen aus
 * dem Rack (`rack.attack`/`rack.release` in ms, Betreiber 2026-12-29); der Limiter-Release bleibt.
 * Betreiber 2026-12-15: der Limiter ist standardmäßig AN (Ceiling −1,0 dBFS) und
 * schützt Main/PA immer. Fehlt `limiter.active` → aktiv; nur ein ausdrücklich
 * gespeichertes `active: false` schaltet ihn aus. Ist masterMONK selbst OFF bzw.
 * nicht gehalten, gelten die Defaults (also aktiv, −1,0 dBFS).
 */
import { MASTERING_DEFAULTS, type MasteringDynamics } from './masteringDynamics';

export const BACKEND_MAIN_LIMITER_DEFAULTS = Object.freeze({
  /** Ceiling in dBFS (bzw. dBTP mit True-Peak). */
  ceilingDb: -1.0,
  /** Limiter- und Detektor-Release in Sekunden. */
  releaseSec: 0.05,
  /** Attack der Gain-Glättung vor dem Limiter in Sekunden. */
  attackSec: 0.01,
  /** True-Peak-Detektor (4×, BS.1770-4) – Default an (PA-Schutz). */
  truePeak: true,
  /** Schwelle relativ zum Ceiling (dB). */
  thresholdOffsetDb: -0.5,
});

export interface BackendMainLimiterSettings {
  active: boolean;
  ceilingDb: number;
  releaseSec: number;
  truePeak: boolean;
  /** Attack/Release der Kompressorstufe vor dem Limiter in Sekunden. */
  compAttackSec: number;
  compReleaseSec: number;
}

/** Default-Zustand (Betreiber 2026-12-15): an, Ceiling −1,0 dBFS. */
export const BACKEND_MAIN_LIMITER_ON: Readonly<BackendMainLimiterSettings> = Object.freeze({
  active: true,
  ceilingDb: BACKEND_MAIN_LIMITER_DEFAULTS.ceilingDb,
  releaseSec: BACKEND_MAIN_LIMITER_DEFAULTS.releaseSec,
  truePeak: BACKEND_MAIN_LIMITER_DEFAULTS.truePeak,
  compAttackSec: BACKEND_MAIN_LIMITER_DEFAULTS.attackSec,
  compReleaseSec: BACKEND_MAIN_LIMITER_DEFAULTS.releaseSec,
});

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Rack-Zeit in ms (Reglerbereich) → Sekunden; ohne gültigen Wert undefined. */
const rackMs = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) / 1000 : undefined;

/**
 * Wertet die masterMONK-Parameter (`backendMain`) aus, exakt wie Backend-Main.
 * `pluginActive`: Plugin selbst aktiv (Backend: `mainProcessorActive`).
 */
export function backendMainLimiterSettings(pluginActive: boolean | undefined, parameters: unknown): BackendMainLimiterSettings {
  // masterMONK OFF/nicht gehalten → Defaults (Limiter an); sonst gespeicherte Werte.
  const cfg = pluginActive ? rec(rec(parameters).limiter) : {};
  const rack = pluginActive ? rec(rec(parameters).rack) : {};
  const d = BACKEND_MAIN_LIMITER_DEFAULTS;
  const releaseSec = typeof cfg.releaseSec === 'number' && Number.isFinite(cfg.releaseSec) && cfg.releaseSec > 0 ? cfg.releaseSec : d.releaseSec;
  return {
    active: cfg.active !== false,
    ceilingDb: typeof cfg.ceilingDb === 'number' && Number.isFinite(cfg.ceilingDb) ? cfg.ceilingDb : d.ceilingDb,
    releaseSec,
    truePeak: typeof cfg.truePeak === 'boolean' ? cfg.truePeak : d.truePeak,
    compAttackSec: rackMs(rack.attack, 0.5, 30) ?? d.attackSec,
    compReleaseSec: rackMs(rack.release, 20, 300) ?? releaseSec,
  };
}

/** Schwelle des Gain-Computers in dBFS (Ceiling − 0,5 dB). */
function backendMainLimiterThresholdDb(ceilingDb: number): number {
  return ceilingDb + BACKEND_MAIN_LIMITER_DEFAULTS.thresholdOffsetDb;
}

/**
 * Parametriert eine `MasteringDynamics` wie Backend-Main. Bei `active: false`
 * wird sie zur reinen Verzögerung (Ratio 1, Makeup 1, Ceiling ∞): kein Eingriff,
 * Lookahead bleibt (der Monitor behält damit seine feste PDC, Backend-Main
 * rechnet die Stufe dann gar nicht). Allokationsfrei, pro Block aufrufbar.
 */
export function configureBackendMainLimiter(d: MasteringDynamics, s: BackendMainLimiterSettings): void {
  d.makeup = 1;
  d.knee = MASTERING_DEFAULTS.knee;
  if (s.active) {
    d.threshold = backendMainLimiterThresholdDb(s.ceilingDb);
    d.ratio = MASTERING_DEFAULTS.ratio;
    d.ceiling = Math.pow(10, s.ceilingDb / 20);
  } else {
    d.threshold = 0;
    d.ratio = 1;
    d.ceiling = Number.POSITIVE_INFINITY;
  }
  d.setTimes(s.compAttackSec, s.compReleaseSec, s.releaseSec);
}
