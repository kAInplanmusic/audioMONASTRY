/**
 * eqMONK · Kurve und Vorpegel-Empfehlung der Oberfläche (TODO 2.4 B3/B4)
 * =====================================================================
 * Reine Funktionen ohne React/DOM: Das Terminal zeichnet seine Kurve mit
 * denselben RBJ-Biquads wie Engine und Bounce-Adapter (`shared/eqMath.ts`,
 * Bänder aus `shared/eqBands.ts`). Der Vorpegel wirkt frequenzunabhängig.
 */
import { EQ_BANDS, EQ_PREAMP_MIN_DB, isEqBandType, sanitizeEqPreampDb, sanitizeEqSlope, type EqBandType } from '../../shared/eqBands';
import { chainResponseDb, recommendPreamp, type EqBandParams } from '../../shared/eqMath';

/** Abtastrate der Anzeige (Kurvenform; Engine-Rate kann abweichen). */
export const EQ_CURVE_SAMPLE_RATE = 48000;
/** Kleine Reserve über der größten Anhebung (dB). */
export const EQ_PREAMP_RESERVE_DB = 0.5;

/** TODO 2.4 C2: Typ/Steilheit je Band (fehlend = SSOT-Standard bzw. 12 dB/Okt.). */
export interface EqTerminalShapes {
  types?: readonly (EqBandType | string)[];
  slopes?: readonly number[];
}

/** 12 SSOT-Bänder mit den Gains/Q (und ggf. Typ/Steilheit) des Terminals. */
export function eqTerminalBands(gains: readonly number[], qs: readonly number[], shapes?: EqTerminalShapes): EqBandParams[] {
  return EQ_BANDS.map((b, i) => {
    const t = shapes?.types?.[i];
    return {
      type: isEqBandType(t) ? t : b.type,
      freq: b.freq,
      q: Number.isFinite(qs[i]) && qs[i] > 0 ? qs[i] : b.q,
      gainDb: Number.isFinite(gains[i]) ? gains[i] : 0,
      slope: sanitizeEqSlope(shapes?.slopes?.[i]),
    };
  });
}

/** Angezeigter Frequenzgang (dB) an `freqs`: Bandkette + Vorpegel. */
export function eqTerminalCurveDb(
  gains: readonly number[],
  qs: readonly number[],
  preampDb: number,
  freqs: readonly number[],
  sampleRate = EQ_CURVE_SAMPLE_RATE,
  shapes?: EqTerminalShapes,
): number[] {
  const pre = sanitizeEqPreampDb(preampDb);
  return chainResponseDb(eqTerminalBands(gains, qs, shapes), freqs, sampleRate).map((db) => db + pre);
}

/**
 * Vorpegel-Vorschlag für die aktuellen Bänder: mindestens die größte Anhebung
 * der Kette plus `EQ_PREAMP_RESERVE_DB`, auf 0,1 dB nach unten gerundet und auf
 * die Vorpegel-Grenze geklemmt; ohne Anhebung 0 dB.
 */
export function eqTerminalPreampSuggestion(
  gains: readonly number[],
  qs: readonly number[],
  sampleRate = EQ_CURVE_SAMPLE_RATE,
  shapes?: EqTerminalShapes,
): { maxGainDb: number; preampDb: number } {
  const r = recommendPreamp(eqTerminalBands(gains, qs, shapes), sampleRate, EQ_PREAMP_RESERVE_DB);
  if (r.preampDb >= 0) return { maxGainDb: r.maxGainDb, preampDb: 0 };
  const rounded = Math.floor(r.preampDb * 10 + 1e-9) / 10;
  return { maxGainDb: r.maxGainDb, preampDb: Math.max(EQ_PREAMP_MIN_DB, rounded) };
}
