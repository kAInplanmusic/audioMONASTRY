/**
 * Geprüfte KI-/Sprachbefehle für die Mastering-Kette (`suite` von masterMONK und dspMONK).
 * Grenzen kommen aus `masterSuiteSettings.ts` – dieselbe Quelle wie Regler und Ton. Rein: rechnet nur den
 * neuen `suite`-Stand aus; Halterprüfung und Schreiben macht die Kommando-Registry.
 *
 * Bewusst NICHT enthalten: der Lautsprecher-Ausgang (`output`) von dspMONK. Weichen und Limiter schützen
 * die Hochtöner und bleiben Handarbeit.
 */
import { MASTER_EQ_BAND_COUNT, type EqBandType } from '../../../shared/eqBands';
import { shiftEqGains } from '../audio/eqGainShift';
import {
  COMP_RANGES, DSP_MAX_FILTERS, LIMIT_RANGES, MB_BAND_RANGES, MB_RANGES, SAT_RANGES, STEREO_RANGES,
  filterSpec, masterEqSettings, rangeValue, type Range,
} from './masterSuiteSettings';

type Raw = Record<string, unknown>;
const rec = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : {});

/** Stufen zum Ein-/Ausschalten. masterMONK: `eq` = 15-Band-EQ, sein Limiter ist fest; dspMONK: `filters` = freie Filter. */
export const MASTER_STAGES = ['eq', 'sat', 'mb', 'comp', 'stereo'] as const;
export const DSP_STAGES = ['filters', 'sat', 'mb', 'comp', 'stereo', 'limiter'] as const;

const group = (stage: string, ranges: Record<string, Range>, keys = Object.keys(ranges)): [string, Range][] =>
  keys.map((key) => [`${stage}.${key}`, ranges[key]]);
const SHARED = [
  ...group('sat', SAT_RANGES), ...group('mb', MB_RANGES), ...group('mb', MB_BAND_RANGES, ['threshold', 'ratio']),
  ...group('comp', COMP_RANGES), ...group('stereo', STEREO_RANGES), ...group('limiter', LIMIT_RANGES, ['gain']),
];
/** Regler je Kette. `mb.threshold`/`mb.ratio` gelten für alle drei Bänder. */
export const MASTER_PARAM_RANGES: Readonly<Record<string, Range>> = Object.fromEntries(SHARED);
export const DSP_PARAM_RANGES: Readonly<Record<string, Range>> = Object.fromEntries([...SHARED, ...group('limiter', LIMIT_RANGES, ['ceiling', 'release'])]);

/**
 * Filterarten, die ein Befehl setzen darf, mit erlaubter Frequenz: ein Hoch-/Tiefpass quer durch die Mitten
 * nähme dem Main den Ton. Bandpass, Allpass, Tilt und Linkwitz bleiben Handarbeit.
 */
export const COMMAND_FILTER_FREQS: Readonly<Partial<Record<EqBandType, readonly [min: number, max: number]>>> = {
  peaking: [20, 20000], lowshelf: [20, 1000], highshelf: [1000, 20000], notch: [20, 20000], highpass: [20, 200], lowpass: [5000, 20000],
};

/** 15-Band-EQ: Bänder `first-last` um `delta` dB verschieben (±12 dB wie die Regler). */
export function shiftMasterEq(suite: Raw, bands: string, deltaDb: number): Raw {
  const eq = masterEqSettings(suite.eq);
  if (!eq.on) throw new Error('15-Band-EQ zuerst einschalten: stage_on(eq).');
  return { ...suite, eq: { ...rec(suite.eq), gains: shiftEqGains(eq.gains, bands, deltaDb, MASTER_EQ_BAND_COUNT) } };
}

export function switchStage(plugin: 'master' | 'dsp', suite: Raw, stage: string, on: boolean): Raw {
  const stages: readonly string[] = plugin === 'master' ? MASTER_STAGES : DSP_STAGES;
  if (!stages.includes(stage)) throw new Error(`Unbekannte Stufe '${stage}'. Möglich: ${stages.join(', ')}.`);
  return stage === 'filters' ? { ...suite, filtersOn: on } : { ...suite, [stage]: { ...rec(suite[stage]), on } };
}

export function setStageParam(plugin: 'master' | 'dsp', suite: Raw, param: string, value: number): Raw {
  const ranges = plugin === 'master' ? MASTER_PARAM_RANGES : DSP_PARAM_RANGES;
  if (!Object.hasOwn(ranges, param) || !Number.isFinite(value)) throw new Error(`Unbekannter Regler oder Wert: ${param} = ${value}.`);
  const [stage, key] = param.split('.'), current = rec(suite[stage]), next = rangeValue(value, ranges[param]);
  if (stage === 'mb' && Object.hasOwn(MB_BAND_RANGES, key)) {
    const bands = Array.isArray(current.bands) ? current.bands : [];
    return { ...suite, mb: { ...current, bands: [0, 1, 2].map((i) => ({ ...rec(bands[i]), [key]: next })) } };
  }
  return { ...suite, [stage]: { ...current, [key]: next } };
}

/** Freien Filter in Platz `slot` (1-basiert) setzen; der nächste freie Platz hängt an. Mehrfach ausführen ändert nichts. */
export function setDspFilter(suite: Raw, slot: number, type: string, freq: number, gainDb: number): Raw {
  const filters = Array.isArray(suite.filters) ? suite.filters.slice(0, DSP_MAX_FILTERS) : [];
  if (!Number.isInteger(slot) || slot < 1 || slot > DSP_MAX_FILTERS || slot > filters.length + 1) {
    throw new Error(`Filterplatz ${slot} gibt es nicht. Möglich: 1–${Math.min(DSP_MAX_FILTERS, filters.length + 1)}.`);
  }
  const allowed = Object.hasOwn(COMMAND_FILTER_FREQS, type) ? COMMAND_FILTER_FREQS[type as EqBandType] : undefined;
  if (!allowed || !(freq >= allowed[0] && freq <= allowed[1])) {
    throw new Error(allowed ? `${type} erwartet ${allowed[0]}–${allowed[1]} Hz.` : `Filterart '${type}' ist per Befehl nicht möglich.`);
  }
  const old = rec(filters[slot - 1]);
  const spec = filterSpec({ type, freq, gain: Math.max(-12, Math.min(12, gainDb)), q: old.type === type ? old.q : type === 'peaking' ? 1 : type === 'notch' ? 6 : 0.707, slope: old.type === type ? old.slope : 12 });
  return { ...suite, filters: Object.assign([...filters], { [slot - 1]: spec }) };
}
