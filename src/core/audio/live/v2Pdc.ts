/**
 * audioMONASTRY · V2-PDC (Phase 2)
 * =================================
 * PDC-Werte für den V2-Pfad. Der Mastering-Lookahead (5 ms) verzögert das
 * Hauptsignal; andere Pfade (Cue/Monitor, Scheduler-Referenz) müssen um
 * denselben Betrag kompensiert werden, damit nichts phasenverschoben/verfrüht
 * ankommt.
 *
 * RT-AUDIT-P0-004: Der Wert ist jetzt die ECHTE Latenz des `MasteringNode`
 * (Delay-Line des Lookahead-Limiters, `src/core/dsp/masteringDynamics.ts`
 * liest genau diese Funktion). Vorher rechnete die PDC 5 ms ein, die der
 * V2-Pfad nicht hatte. Kompensiert wird im V2-Pfad der Cue-Weg zum Monitor
 * (`V2MonitorGraph.cuePdc`); die Step-Clock kann es über
 * `pdcCompensationSamples` (`V2SampleClock`).
 */

import { lr4Response, SPATIAL_CROSSOVER_HZ } from '../../spatial/v2/bassManagement';

export const V2_MASTERING_LOOKAHEAD_SEC = 0.005;

/** Lookahead-Tiefe in Samples bei gegebener Sample-Rate (Default 48 kHz). */
export function v2MasteringLookaheadSamples(sampleRate = 48000): number {
  return Math.max(16, Math.round(V2_MASTERING_LOOKAHEAD_SEC * sampleRate));
}

/**
 * Kompensiert einen Step-Frame um den Mastering-Lookahead.
 * Der Scheduler feuert damit so viele Samples früher, wie der spätere
 * Lookahead-Mastering-Knoten das Signal verzögert – das hörbare Ereignis
 * landet wieder exakt auf dem musikalischen Raster.
 */
export function compensateV2StepFrame(frame: number, sampleRate = 48000): number {
  return frame - v2MasteringLookaheadSamples(sampleRate);
}

/**
 * spatialMONK · abtastratenabhängige Render-/Faltungs-PDC (SP-P1-06)
 * ===================================================================
 * Ausgewiesene Verzögerung des Spatial-Monitorpfads je Abtastrate in GANZEN
 * Samples (keine Gleitkomma-Akkumulation ⇒ kein Drift über die Laufzeit).
 * Bestandteile:
 *  - `convolutionSamples`: HRIR-Faltung (UPOLS, Kern ab Index 0) = 0.
 *  - `crossoverSamples`: LR4-Bass-Management ist IIR ohne Vorschau = 0;
 *    seine Gruppenlaufzeit bei fc (`crossoverGroupDelayMs`) ist
 *    frequenzabhängig, wird nur angezeigt und NICHT als PDC verschoben.
 *  - `blockSamples`: ein Render-Quantum (128) – Blockgröße, unvermeidbar.
 *  - `tapReadSamples`: Abgriff der VirtualSpatialOutput liest blockweise
 *    nach (1 Quantum); betrifft nur Abgriffe (Meter/Export), nie Main/PA.
 * Main/PA bekommt durch spatialMONK 0 zusätzliche Samples.
 */
export const SPATIAL_RENDER_QUANTUM = 128;

/** Gruppenlaufzeit der LR4-Summe (Allpass) bei `hz`, numerisch aus der Phase. */
export function lr4SumGroupDelaySec(sampleRate: number, hz: number, crossoverHz = hz): number {
  const phase = (f: number) => {
    const a = lr4Response(sampleRate, 'lowpass', f, crossoverHz), b = lr4Response(sampleRate, 'highpass', f, crossoverHz);
    return Math.atan2(a.im + b.im, a.re + b.re);
  };
  const df = Math.max(1e-3, hz * 1e-4);
  let dphi = phase(hz + df) - phase(hz - df);
  if (dphi > Math.PI) dphi -= 2 * Math.PI; else if (dphi < -Math.PI) dphi += 2 * Math.PI;
  return -dphi / (2 * Math.PI * 2 * df);
}

export interface SpatialOutputPdc {
  sampleRate: number;
  convolutionSamples: number;
  crossoverSamples: number;
  blockSamples: number;
  tapReadSamples: number;
  /** Summe für den privaten Monitor (Faltung + Crossover + Block). */
  monitorSamples: number;
  /** Zusätzliche Verzögerung für Main/PA durch spatialMONK: immer 0. */
  mainSamples: 0;
  monitorMs: number;
  crossoverGroupDelayMs: number;
}

export function spatialOutputPdc(sampleRate: number, opts: { binaural?: boolean; bassManagement?: boolean;
  crossoverHz?: number } = {}): SpatialOutputPdc {
  if (!(Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 192000)) throw new RangeError('Invalid sample rate');
  const convolutionSamples = 0;
  const crossoverSamples = 0;
  const blockSamples = SPATIAL_RENDER_QUANTUM;
  const monitorSamples = convolutionSamples + crossoverSamples + blockSamples;
  const fc = Math.max(40, Math.min(200, opts.crossoverHz ?? SPATIAL_CROSSOVER_HZ));
  const crossoverGroupDelayMs = opts.bassManagement ? lr4SumGroupDelaySec(sampleRate, fc) * 1000 : 0;
  return {
    sampleRate, convolutionSamples, crossoverSamples, blockSamples, tapReadSamples: SPATIAL_RENDER_QUANTUM,
    monitorSamples, mainSamples: 0, monitorMs: monitorSamples / sampleRate * 1000, crossoverGroupDelayMs,
  };
}

/**
 * Frame-Position eines Blocks: ganzzahlig aus der Blocknummer, nie per
 * Zeit-Addition (`t += 128/sr`) ⇒ kein Drift über beliebig viele Blöcke.
 */
export function spatialBlockEndFrame(blockIndex: number, pdcSamples = 0): number {
  return (blockIndex + 1) * SPATIAL_RENDER_QUANTUM - pdcSamples;
}
