/**
 * Reine Makro→Parameter-Abbildung des mixerMONK (Makro 1–3, FX LOCK).
 *
 * Wirkt auf den lokalen V2-Monitor des Mixer-Halters
 * (`audioEngine.setMasterFilter` / `setMasterEffectLevel` / `applyBuildUp`).
 * Makro 1–3 und FX LOCK wirken zusätzlich im Backend-Main
 * (`server/backendMainProcessorControl.ts`, `server/backendMainProcessors.ts`).
 */

/** Totzone um die Mitte: |v| darunter = Bypass. */
export const FILTER_DEAD_ZONE = 0.02;
/** Tiefpass: v→0 offen (20 kHz), v = −1 → 200 Hz. */
export const LOWPASS_OPEN_HZ = 20000;
export const LOWPASS_MIN_HZ = 200;
/** Hochpass: v→0 offen (20 Hz), v = +1 → 2 kHz. */
export const HIGHPASS_OPEN_HZ = 20;
export const HIGHPASS_MAX_HZ = 2000;

export type FilterMacro =
  | { kind: 'bypass' }
  | { kind: 'lowpass'; cutoffHz: number }
  | { kind: 'highpass'; cutoffHz: number };

const clamp = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0;

/** Logarithmische Interpolation a→b über t∈[0,1]. */
const logLerp = (a: number, b: number, t: number): number => a * Math.pow(b / a, t);

/**
 * Makro 1 (bipolar, v ∈ −1..1). Die Totzone wird herausgerechnet, damit der
 * Sweep direkt am Rand der Totzone beim offenen Wert beginnt (kein Sprung).
 */
export function filterMacro(value: number): FilterMacro {
  const v = clamp(value, -1, 1);
  const mag = Math.abs(v);
  if (mag < FILTER_DEAD_ZONE) return { kind: 'bypass' };
  const t = (mag - FILTER_DEAD_ZONE) / (1 - FILTER_DEAD_ZONE);
  return v < 0
    ? { kind: 'lowpass', cutoffHz: logLerp(LOWPASS_OPEN_HZ, LOWPASS_MIN_HZ, t) }
    : { kind: 'highpass', cutoffHz: logLerp(HIGHPASS_OPEN_HZ, HIGHPASS_MAX_HZ, t) };
}

/** Makro 2: FX-Return-Anteil (wet) 0..1, linear, geklemmt. */
export function fxMacroWet(value: number): number {
  return clamp(value, 0, 1);
}

/** Makro 3: Build-up-Schwelle; aktiv ab > 0,5 (Wert auf 0..1 geklemmt). */
export const BUILD_THRESHOLD = 0.5;
export function buildMacroActive(value: number): boolean {
  return clamp(value, 0, 1) > BUILD_THRESHOLD;
}

/**
 * Makro 3: Build-up-Kette (HQ-Hall → Effekt), gemeinsame Quelle für den lokalen
 * Monitor (`audioEngine.applyBuildUp`) und den Backend-Main.
 */
export const BUILD_UP_REVERB = Object.freeze({ mix: 0.6, decayS: 2.0, damping: 0.5, sizeScale: 1.5 });
export const BUILD_UP_FX = Object.freeze({ wet: 0.8, feedback: 0.5, rate: 0.3, depth: 0.7 });
/** Lokaler Monitor nach Build-up-Ende (Master-FX-Rest, wie bisher). */
export const BUILD_UP_RELEASE_FX = Object.freeze({ wet: 0.2, feedback: 0, rate: 0, depth: 0 });

/**
 * FX LOCK sperrt Makro 2 und 3 (nicht Makro 1). Gibt zurück, ob ein geänderter
 * Makrowert jetzt angewendet werden darf. Bei gesperrtem Lock bleibt der alte
 * Wert "zuletzt angewendet", sodass nach dem Entsperren nachgezogen wird.
 */
export function shouldApplyMacro(
  macro: 'flt' | 'fx' | 'build',
  fxLock: boolean,
  value: number,
  lastApplied: number,
): boolean {
  if (macro !== 'flt' && fxLock) return false;
  return value !== lastApplied;
}

/**
 * FX-LOCK-Riegel für Makro 2/3, gemeinsam für Backend-Main und lokalen Monitor
 * (MixerDesk). Erster Wert nach `reset()` wird immer übernommen (auch bei
 * gesperrtem Lock); danach friert FX LOCK den zuletzt angewendeten Wert ein,
 * nach dem Entsperren wird nachgezogen. Allokationsfrei.
 */
export class MacroLatch {
  applied = Number.NaN;
  constructor(readonly macro: 'fx' | 'build') {}
  /** Liefert true, wenn sich der angewendete Wert geändert hat. */
  update(value: number, fxLock: boolean): boolean {
    if (Number.isNaN(this.applied) || shouldApplyMacro(this.macro, fxLock, value, this.applied)) {
      const changed = !Object.is(this.applied, value);
      this.applied = value;
      return changed;
    }
    return false;
  }
  reset(): void { this.applied = Number.NaN; }
}
