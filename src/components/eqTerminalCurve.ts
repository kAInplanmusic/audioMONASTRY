/**
 * eqMONK · Kurve und Vorpegel-Empfehlung der Oberfläche (TODO 2.4 B3/B4)
 * =====================================================================
 * Reine Funktionen ohne React/DOM: Das Terminal zeichnet seine Kurve mit
 * denselben RBJ-Biquads wie Engine und Bounce-Adapter (`shared/eqMath.ts`,
 * Bänder aus `shared/eqBands.ts`). Der Vorpegel wirkt frequenzunabhängig.
 */
import { EQ_BANDS, EQ_GAIN_MAX_DB, EQ_GAIN_MIN_DB, EQ_PREAMP_MIN_DB, isEqBandType, resolveEqDesign, type EqDesign, sanitizeEqChannelMode, sanitizeEqPreampDb, sanitizeEqSlope, type EqBandType, type EqChannelMode } from '../../shared/eqBands';
import { chainResponseDb, eqSafeStartDb, recommendPreamp, type EqBandParams } from '../../shared/eqMath';

/** Abtastrate der Anzeige (Kurvenform; Engine-Rate kann abweichen). */
export const EQ_CURVE_SAMPLE_RATE = 48000;
/** Kleine Reserve über der größten Anhebung (dB). */
export const EQ_PREAMP_RESERVE_DB = 0.5;

/** TODO 2.4 C2: Typ/Steilheit je Band (fehlend = SSOT-Standard bzw. 12 dB/Okt.). */
export interface EqTerminalShapes {
  types?: readonly (EqBandType | string)[];
  slopes?: readonly number[];
  /** TODO 2.4 C4: Entwurf der Glocken (`'matched'` = analog-genau, sonst RBJ). */
  design?: EqDesign | string;
}

/** TODO 2.4 C4: Entwurf der Glocken des eqMONK (Session-Setting `design`). */
export type { EqDesign };
/** Fehlend/ungültig = Standard matched; nur `'rbj'` bleibt RBJ (`resolveEqDesign`). */
export function sanitizeEqDesign(v: unknown): EqDesign {
  return resolveEqDesign(v);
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
      ...(resolveEqDesign(shapes?.design) === 'matched' ? { matched: true } : {}),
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

/** TODO 2.4 C6: Ergebnis des Ladens einer fremden Kurve (Datei, fremdes Preset, Messung). */
export interface EqForeignLoad {
  gains: number[]; qs: number[]; preampDb: number;
  types: EqBandType[]; slopes: number[];
  /** TODO 2.4 C3: Kanalmodus je Band (fehlend = Stereo). */
  channels: EqChannelMode[];
  /** ≤ 0 dB; 0 = normal laden, sonst Sicherheitsstart bis zur Halterbestätigung. */
  safeStartDb: number;
}

/**
 * TODO 2.4 C6: fremde Kurve prüfen und den Sicherheitsstart berechnen
 * (`eqSafeStartDb`, Spitze > +6 dB oder Pegelanstieg > 3 dB inkl. Vorpegel).
 * Ungültige Eingabe → null. Eigene Presets laufen nicht hierüber.
 */
export function eqForeignLoad(raw: unknown, sampleRate = EQ_CURVE_SAMPLE_RATE): EqForeignLoad | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { gains?: unknown; qs?: unknown; preampDb?: unknown; types?: unknown; slopes?: unknown; channels?: unknown };
  if (!Array.isArray(r.gains) || r.gains.length !== EQ_BANDS.length) return null;
  const gains = EQ_BANDS.map((_, i) => {
    const g = Number((r.gains as unknown[])[i]);
    return Number.isFinite(g) ? Math.max(EQ_GAIN_MIN_DB, Math.min(EQ_GAIN_MAX_DB, g)) : 0;
  });
  const qs = EQ_BANDS.map((b, i) => {
    const q = Array.isArray(r.qs) ? Number(r.qs[i]) : NaN;
    return Number.isFinite(q) && q > 0 ? q : b.q;
  });
  const types = EQ_BANDS.map((b, i) => {
    const t = Array.isArray(r.types) ? r.types[i] : undefined;
    return isEqBandType(t) ? t : b.type;
  });
  const slopes = EQ_BANDS.map((_, i) => sanitizeEqSlope(Array.isArray(r.slopes) ? r.slopes[i] : undefined));
  const channels = EQ_BANDS.map((_, i) => sanitizeEqChannelMode(Array.isArray(r.channels) && r.channels.length === EQ_BANDS.length ? r.channels[i] : undefined));
  const preampDb = sanitizeEqPreampDb(r.preampDb);
  const { safeStartDb } = eqSafeStartDb(eqTerminalBands(gains, qs, { types, slopes }), preampDb, sampleRate);
  return { gains, qs, preampDb, types, slopes, channels, safeStartDb };
}
