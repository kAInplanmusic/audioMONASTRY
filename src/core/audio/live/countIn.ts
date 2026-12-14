/**
 * audioMONASTRY · Count-in (TODO 2.6 I2)
 * ======================================
 * Vorzähler von 1 oder 2 Takten vor einer Aufnahme (recordMONK, voiceMONK,
 * instruMONK). Einstellung je Plugin im Session-Plugin-Stand (`countInBars`,
 * Standard 0 = aus); nur der Halter schreibt (writePluginSettings ist
 * haltergebunden). Nichts auf dem Gerät.
 *
 * Zeitbasis ist die Transport-Uhr im v2SinkProcessor (`V2Metronome`): der
 * Vorzähler beginnt auf der nächsten Takt-Eins, klickt Schläge/Takt × N und
 * meldet die darauf folgende Eins als Aufnahmestart. Kein setTimeout, kein
 * zweiter Transport. Diese Datei enthält nur die reine Rasterrechnung und die
 * Einstellungslogik (testbar ohne AudioWorklet).
 */
import { timeSignatureParts } from './V2Metronome';

export const COUNT_IN_CHOICES = [0, 1, 2] as const;
export type CountInBars = (typeof COUNT_IN_CHOICES)[number];
export const DEFAULT_COUNT_IN_BARS: CountInBars = 0;

/** Plugins mit Aufnahme-Vorzähler. */
export const COUNT_IN_PLUGINS = ['record', 'voice', 'instru'] as const;

export function sanitizeCountInBars(value: unknown): CountInBars {
  return value === 1 || value === 2 ? value : 0;
}

/** Wert aus einem Plugin-Stand (Session) lesen; fehlt/ungültig → aus. */
export function countInBarsFromSettings(settings: unknown): CountInBars {
  if (!settings || typeof settings !== 'object') return DEFAULT_COUNT_IN_BARS;
  return sanitizeCountInBars((settings as { countInBars?: unknown }).countInBars);
}

/** Takt in Samples: BPM zählt immer Viertel; x/8 → Achtel = halbe Viertel. */
export function barLengthFrames(bpm: number, timeSignature: unknown, sampleRate: number): number {
  const p = timeSignatureParts(timeSignature);
  const beatFrames = (60 / bpm) * sampleRate * (p.denominator === 8 ? 0.5 : 1);
  return p.numerator * beatFrames;
}

export interface CountInPlan {
  /** Erste Eins des Vorzählers (nächste Taktgrenze ab `armFrame`). */
  countInStartFrame: number;
  /** Aufnahmestart: Eins nach N Takten Vorzähler. */
  recordStartFrame: number;
  /** Anzahl Vorzähler-Klicks = Schläge/Takt × N. */
  clicks: number;
  beatsPerBar: number;
}

/**
 * Reine Rasterrechnung. `barOriginFrame` ist die Eins des ersten Takts seit
 * Transport-Start; eine Anforderung genau auf einer Taktgrenze nutzt diese.
 */
export function computeCountInPlan(opts: {
  armFrame: number;
  barOriginFrame: number;
  bpm: number;
  timeSignature: unknown;
  bars: number;
  sampleRate: number;
}): CountInPlan {
  const bars = sanitizeCountInBars(opts.bars);
  const barFrames = barLengthFrames(opts.bpm, opts.timeSignature, opts.sampleRate);
  const since = Math.max(0, opts.armFrame - opts.barOriginFrame);
  const countInStartFrame = opts.barOriginFrame + Math.ceil(since / barFrames - 1e-9) * barFrames;
  const beatsPerBar = timeSignatureParts(opts.timeSignature).numerator;
  return {
    countInStartFrame,
    recordStartFrame: countInStartFrame + bars * barFrames,
    clicks: beatsPerBar * bars,
    beatsPerBar,
  };
}

/** Anzeige „4-3-2-1“: verbleibende Schläge im laufenden Vorzähler-Takt. */
export function countInDisplay(remainingClicks: number, beatsPerBar: number): number {
  if (remainingClicks <= 0 || beatsPerBar <= 0) return 0;
  return ((remainingClicks - 1) % beatsPerBar) + 1;
}
