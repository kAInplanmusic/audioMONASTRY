/**
 * Mastering-Kette: Einstellungen, Grenzen und Vorgaben (Betreiber 2026-12-29)
 * ===========================================================================
 * Gespeichert in der Session: masterMONK `suite` (15-Band-EQ), dspMONK `suite` (freie Filter und
 * eigener Limiter). Oberfläche, Backend-Main, Monitor und Export lesen dieselben Grenzen von hier.
 * Alles ist Vorgabe „aus": eine Kette ohne gespeicherten Stand ist bitgleich neutral.
 */
import { MASTER_EQ_BANDS, isEqBandType, sanitizeEqSlope, toEqBandQs, toEqBandValues } from '../../../shared/eqBands';
import type { FilterKind, FilterSpec } from './filterBank';

/** Regler: [Minimum, Maximum, Vorgabe]. */
export type Range = readonly [min: number, max: number, def: number];

export const SAT_RANGES = {
  drive: [0, 18, 0], mix: [0, 1, 1], exciter: [0, 1, 0], exciterHz: [2000, 12000, 5000],
} as const satisfies Record<string, Range>;
export const COMP_RANGES = {
  threshold: [-40, 0, -14], ratio: [1, 10, 2], attack: [0.5, 100, 20], release: [20, 1000, 150], knee: [0, 18, 6], makeup: [0, 12, 0], mix: [0, 1, 1],
} as const satisfies Record<string, Range>;
export const MB_RANGES = { low: [40, 400, 120], high: [800, 8000, 2500] } as const satisfies Record<string, Range>;
export const MB_BAND_RANGES = {
  threshold: [-50, 0, -20], ratio: [1, 10, 2], attack: [0.5, 100, 20], release: [20, 1000, 150], gain: [-12, 12, 0],
} as const satisfies Record<string, Range>;
/** Zeiten je Band: Bässe langsam, Höhen schnell. */
const MB_TIMES: readonly (readonly [attack: number, release: number])[] = [[30, 250], [15, 150], [5, 80]];
export const STEREO_RANGES = { width: [0, 2, 1], monoHz: [20, 300, 20], depth: [0, 1, 0] } as const satisfies Record<string, Range>;
export const LIMIT_RANGES = { gain: [0, 12, 0], ceiling: [-12, 0, -1], release: [10, 1000, 80] } as const satisfies Record<string, Range>;
/** `monoHz` am unteren Anschlag = Bässe bleiben stereo. */
export const STEREO_MONO_OFF_HZ = 20;
/** Freie Filter je Kette in dspMONK. */
export const DSP_MAX_FILTERS = 12;

type Values<R extends Record<string, Range>> = { [K in keyof R]: number };
export interface SuiteSettings {
  filters: FilterSpec[];
  eqOn: boolean;
  sat: Values<typeof SAT_RANGES> & { on: boolean; tube: boolean };
  mb: Values<typeof MB_RANGES> & { on: boolean; bands: Values<typeof MB_BAND_RANGES>[] };
  comp: Values<typeof COMP_RANGES> & { on: boolean };
  stereo: Values<typeof STEREO_RANGES> & { on: boolean };
  limiter: Values<typeof LIMIT_RANGES> & { on: boolean };
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

export function rangeValue(v: unknown, [min, max, def]: Range): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def;
}
function values<R extends Record<string, Range>>(raw: unknown, ranges: R): Values<R> {
  const r = rec(raw);
  return Object.fromEntries(Object.entries(ranges).map(([k, range]) => [k, rangeValue(r[k], range)])) as Values<R>;
}

export interface MasterEqSettings { on: boolean; gains: number[]; qs: number[]; types: FilterKind[] }

/** 15-Band-EQ von masterMONK (`suite.eq`). */
export function masterEqSettings(raw: unknown): MasterEqSettings {
  const r = rec(raw), types = Array.isArray(r.types) && r.types.length === MASTER_EQ_BANDS.length ? r.types : [];
  return {
    on: r.on === true,
    gains: toEqBandValues(r.gains, 0, MASTER_EQ_BANDS).map((g) => Math.max(-24, Math.min(24, g))),
    qs: toEqBandQs(r.qs, MASTER_EQ_BANDS),
    types: MASTER_EQ_BANDS.map((b, i) => (isEqBandType(types[i]) ? types[i] : b.type)),
  };
}

export function filterSpec(raw: unknown): FilterSpec | null {
  const r = rec(raw), type = r.type;
  if (type !== 'linkwitz' && !isEqBandType(type)) return null;
  const spec: FilterSpec = { type, freq: rangeValue(r.freq, [10, 20000, 1000]), gain: rangeValue(r.gain, [-24, 24, 0]), q: rangeValue(r.q, [0.1, 18, 0.707]), slope: sanitizeEqSlope(r.slope) };
  if (type === 'linkwitz') { spec.targetFreq = rangeValue(r.targetFreq, [10, 200, 30]); spec.targetQ = rangeValue(r.targetQ, [0.3, 2, 0.707]); }
  return spec;
}

/** Freie Filterliste (dspMONK); abgeschaltete und ungültige Einträge fallen weg. */
export function filterSpecs(raw: unknown, max: number): FilterSpec[] {
  const out: FilterSpec[] = [];
  for (const entry of Array.isArray(raw) ? raw.slice(0, max) : []) {
    const spec = rec(entry).on === false ? null : filterSpec(entry);
    if (spec) out.push(spec);
  }
  return out;
}

export function suiteSettings(raw: unknown): SuiteSettings {
  const r = rec(raw), sat = rec(r.sat), mb = rec(r.mb), bands = Array.isArray(mb.bands) ? mb.bands : [];
  const hasEq = r.eq !== undefined, eq = hasEq ? masterEqSettings(r.eq) : null;
  return {
    eqOn: eq ? eq.on : r.filtersOn !== false,
    filters: eq ? MASTER_EQ_BANDS.map((b, i) => ({ type: eq.types[i], freq: b.freq, gain: eq.gains[i], q: eq.qs[i] })) : filterSpecs(r.filters, DSP_MAX_FILTERS),
    sat: { ...values(sat, SAT_RANGES), on: sat.on === true, tube: sat.tube === true },
    mb: { ...values(mb, MB_RANGES), on: mb.on === true, bands: MB_TIMES.map(([attack, release], i) => values({ attack, release, ...rec(bands[i]) }, MB_BAND_RANGES)) },
    comp: { ...values(r.comp, COMP_RANGES), on: rec(r.comp).on === true },
    stereo: { ...values(r.stereo, STEREO_RANGES), on: rec(r.stereo).on === true },
    limiter: { ...values(r.limiter, LIMIT_RANGES), on: rec(r.limiter).on === true },
  };
}

/** Klangkurve eines Mastering-Presets als `suite.eq` (flach = EQ aus, eqMONK bleibt aktiv). */
export const presetEq = (gains: readonly number[]): { on: boolean; gains: number[] } => ({ on: gains.some((g) => g !== 0), gains: [...gains] });

/** Vorrang (Betreiber 2026-12-29): Ist masterMONK an und sein 15-Band-EQ eingeschaltet, ist eqMONK umgangen. */
export function masterEqOverrides(masterActive: boolean | undefined, suite: unknown): boolean {
  return Boolean(masterActive) && rec(rec(suite).eq).on === true;
}
