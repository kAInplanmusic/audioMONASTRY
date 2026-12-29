/**
 * syntisamplerMONK · Klang des Schicht-Synths
 * ===========================================
 * Ein Klang hat bis zu 4 Schichten mit eigener Quelle, eigenem Filter und
 * eigenen Hüllkurven, dazu zwei LFOs, eine Modulationshüllkurve, 6 Wege der
 * Modulationsmatrix und einfache Effekte.
 *
 * `LAYER_PARAMS` und `PATCH_PARAMS` sind die eine Quelle für Grenzen, Vorgaben
 * und Beschriftung: Oberfläche, Prüfung des Session-Stands und der Test „jeder
 * Regler wirkt“ lesen dieselbe Liste.
 */
import type { Dx7Patch } from '../fmEngine';
import { sanitizeDx7Patch } from '../dx7Sysex';
import { WAVE_NAMES } from './tables';

export const MAX_LAYERS = 4;
export const MAX_ROUTES = 6;
export const LAYER_SOURCES = ['va', 'wave', 'fm', 'grain', 'sample'] as const;
export type LayerSource = (typeof LAYER_SOURCES)[number];
export const SOURCE_LABEL: Record<LayerSource, string> = { va: 'ANALOG', wave: 'WAVE', fm: 'DX7', grain: 'GRANULAR', sample: 'SAMPLE' };
export const FILTER_NAMES = ['AUS', 'LP 12', 'LP 24', 'HP 12', 'BP 12', 'NOTCH'] as const;
export const SHAPE_NAMES = ['SINUS', 'DREIECK', 'SÄGE', 'PULS'] as const;
export const LFO_NAMES = ['SINUS', 'DREIECK', 'SÄGE', 'RECHTECK', 'ZUFALL'] as const;
export const MOD_SOURCES = ['aus', 'LFO 1', 'LFO 2', 'Mod-Hülle', 'Filterhülle', 'Anschlag', 'Tastatur', 'Zufall'] as const;
export const MOD_TARGETS = ['Tonhöhe', 'Cutoff', 'Morph/PW', 'Pegel', 'Panorama', 'FM-Index', 'Korn-Position', 'Resonanz'] as const;

type Unit = 'pct' | 'hz' | 'int' | 'ms' | 'raw' | 'bi';
export interface SyntiParam<K extends string> {
  key: K;
  label: string;
  title: string;
  min: number;
  max: number;
  def: number;
  unit: Unit;
  log?: boolean;
  int?: boolean;
}

const LAYER_NUMBERS = [
  ['level', 'Pegel', 'Pegel der Schicht', 0, 1, 0.8, 'pct'],
  ['pan', 'Pan', 'Panorama der Schicht', -1, 1, 0, 'bi'],
  ['octave', 'Okt', 'Oktavlage', -3, 3, 0, 'int'],
  ['semi', 'HT', 'Halbtöne', -12, 12, 0, 'int'],
  ['fine', 'Fein', 'Feinstimmung in Cent', -50, 50, 0, 'int'],
  ['shape', 'Form', 'Wellenform', 0, 3, 2, 'int'],
  ['pw', 'PW', 'Pulsbreite', 0.05, 0.95, 0.5, 'pct'],
  ['wave', 'Tabelle', 'Wellentabelle', 0, WAVE_NAMES.length - 1, 0, 'int'],
  ['morph', 'Morph', 'Überblendung innerhalb der Wellentabelle', 0, 1, 0, 'pct'],
  ['unison', 'Unison', 'Stimmen je Note', 1, 7, 1, 'int'],
  ['detune', 'Detune', 'Verstimmung der Unison-Stimmen', 0, 1, 0.3, 'pct'],
  ['spread', 'Breite', 'Verteilung im Stereobild', 0, 1, 0.6, 'pct'],
  ['sub', 'Sub', 'Sinus eine Oktave tiefer', 0, 1, 0, 'pct'],
  ['noise', 'Rauschen', 'Rauschanteil', 0, 1, 0, 'pct'],
  ['fmIndex', 'Index', 'Stärke der Modulatoren (Helligkeit)', 0, 2, 1, 'pct'],
  ['gPos', 'Position', 'Lesestelle im Klang', 0, 1, 0.2, 'pct'],
  ['gSize', 'Korn', 'Korngröße in ms', 5, 400, 90, 'int', 'log'],
  ['gDensity', 'Dichte', 'Körner je Sekunde', 1, 120, 28, 'int', 'log'],
  ['gSpray', 'Streuung', 'Zufall in Ort und Zeit', 0, 1, 0.25, 'pct'],
  ['gPitch', 'Tonhöhe', 'Tonhöhe der Körner in Halbtönen', -24, 24, 0, 'int'],
  ['filter', 'Filter', 'Filterart', 0, 5, 1, 'int'],
  ['cutoff', 'Cutoff', 'Eckfrequenz des Filters', 20, 20000, 8000, 'hz', 'log'],
  ['reso', 'Reso', 'Resonanz', 0, 1, 0.15, 'pct'],
  ['envAmt', 'Hülle', 'Filterhülle auf Cutoff (±6 Oktaven)', -1, 1, 0, 'pct'],
  ['key', 'Key', 'Cutoff folgt der Tonhöhe', 0, 1, 0.3, 'pct'],
  ['aA', 'A', 'Lautstärke: Einschwingen', 0.001, 8, 0.005, 'ms', 'log'],
  ['aD', 'D', 'Lautstärke: Abfallen', 0.005, 10, 0.4, 'ms', 'log'],
  ['aS', 'S', 'Lautstärke: Haltepegel', 0, 1, 0.8, 'pct'],
  ['aR', 'R', 'Lautstärke: Ausklingen', 0.005, 12, 0.25, 'ms', 'log'],
  ['fA', 'A', 'Filter: Einschwingen', 0.001, 8, 0.005, 'ms', 'log'],
  ['fD', 'D', 'Filter: Abfallen', 0.005, 10, 0.4, 'ms', 'log'],
  ['fS', 'S', 'Filter: Haltepegel', 0, 1, 0.3, 'pct'],
  ['fR', 'R', 'Filter: Ausklingen', 0.005, 12, 0.3, 'ms', 'log'],
  ['vel', 'Dynamik', 'Wirkung der Anschlagstärke auf den Pegel', 0, 1, 0.6, 'pct'],
] as const;

const PATCH_NUMBERS = [
  ['gain', 'Pegel', 'Gesamtpegel des Synths', 0, 1.5, 0.8, 'pct'],
  ['width', 'Weite', 'Stereobreite (0 = mono)', 0, 2, 1, 'pct'],
  ['glide', 'Glide', 'Gleiten zwischen Noten', 0, 2, 0, 'ms'],
  ['lfo1Shape', 'Form', 'LFO 1: Form', 0, 4, 0, 'int'],
  ['lfo1Rate', 'Tempo', 'LFO 1: Tempo in Hz', 0.02, 20, 4, 'raw', 'log'],
  ['lfo2Shape', 'Form', 'LFO 2: Form', 0, 4, 1, 'int'],
  ['lfo2Rate', 'Tempo', 'LFO 2: Tempo in Hz', 0.02, 20, 0.3, 'raw', 'log'],
  ['modA', 'A', 'Modulationshülle: Einschwingen', 0.001, 8, 0.01, 'ms', 'log'],
  ['modD', 'D', 'Modulationshülle: Abfallen', 0.005, 10, 0.6, 'ms', 'log'],
  ['drive', 'Drive', 'Sättigung', 0, 1, 0, 'pct'],
  ['chorus', 'Chorus', 'Chorus-Anteil', 0, 1, 0, 'pct'],
  ['delay', 'Delay', 'Echo-Anteil', 0, 1, 0, 'pct'],
  ['delayTime', 'Zeit', 'Echo-Zeit', 0.03, 1, 0.33, 'ms', 'log'],
  ['delayFb', 'Rückk.', 'Echo-Rückkopplung', 0, 0.9, 0.35, 'pct'],
  ['reverb', 'Hall', 'Hall-Anteil', 0, 1, 0, 'pct'],
  ['reverbSize', 'Raum', 'Hall-Länge', 0, 1, 0.5, 'pct'],
] as const;

export type LayerNumberKey = (typeof LAYER_NUMBERS)[number][0];
export type PatchNumberKey = (typeof PATCH_NUMBERS)[number][0];

type Row<K extends string> = readonly [K, string, string, number, number, number, Unit, 'log'?];
const describe = <K extends string>(rows: readonly Row<K>[]): Record<K, SyntiParam<K>> =>
  Object.fromEntries(rows.map(([key, label, title, min, max, def, unit, log]) =>
    [key, { key, label, title, min, max, def, unit, log: log === 'log', int: unit === 'int' }])) as Record<K, SyntiParam<K>>;

export const LAYER_PARAMS = describe<LayerNumberKey>(LAYER_NUMBERS);
export const PATCH_PARAMS = describe<PatchNumberKey>(PATCH_NUMBERS);

/** Verweis auf einen Klang: eingebaute Textur (`intern:…`) oder Bibliothek (URL). */
export interface SampleRef { url: string; name: string }

export type SyntiLayer = Record<LayerNumberKey, number> & {
  on: boolean;
  source: LayerSource;
  /** FM-Klang: Index in `DX7_PRESETS`, solange `fmPatch` leer ist. */
  fm: number;
  /** Eigener FM-Klang (aus einer geladenen Bank oder bearbeitet). */
  fmPatch: Dx7Patch | null;
  sample: SampleRef;
  freeze: boolean;
  /** Sample-Quelle: endlos statt einmal. */
  loop: boolean;
};

export interface SyntiRoute { source: number; target: number; depth: number }

export type SyntiPatch = Record<PatchNumberKey, number> & {
  name: string;
  /** Eine Stimme, neue Noten gleiten (Bass/Lead). */
  mono: boolean;
  layers: SyntiLayer[];
  routes: SyntiRoute[];
};

export const DEFAULT_SAMPLE: SampleRef = { url: 'intern:chor', name: 'Textur Chor' };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function numbers<K extends string>(params: Record<K, SyntiParam<K>>, raw: Record<string, unknown>): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of Object.keys(params) as K[]) {
    const p = params[key], v = raw[key];
    const n = typeof v === 'number' && Number.isFinite(v) ? Math.max(p.min, Math.min(p.max, v)) : p.def;
    out[key] = p.int ? Math.round(n) : n;
  }
  return out;
}

export function sanitizeSampleRef(raw: unknown): SampleRef {
  if (!isRecord(raw) || typeof raw.url !== 'string' || !raw.url) return DEFAULT_SAMPLE;
  return { url: raw.url, name: typeof raw.name === 'string' && raw.name ? raw.name.slice(0, 80) : 'Klang' };
}

export function sanitizeLayer(raw: unknown): SyntiLayer {
  const r = isRecord(raw) ? raw : {};
  return {
    ...numbers(LAYER_PARAMS, r),
    on: r.on !== false,
    source: LAYER_SOURCES.includes(r.source as LayerSource) ? r.source as LayerSource : 'va',
    fm: typeof r.fm === 'number' && Number.isInteger(r.fm) && r.fm >= 0 && r.fm < 64 ? r.fm : 0,
    fmPatch: isRecord(r.fmPatch) ? sanitizeDx7Patch(r.fmPatch) : null,
    sample: sanitizeSampleRef(r.sample),
    freeze: r.freeze === true,
    loop: r.loop !== false,
  };
}

const EMPTY_ROUTE: SyntiRoute = { source: 0, target: 1, depth: 0 };

/** Beliebige Daten (Session, Preset-Datei) auf einen gültigen Klang bringen. */
export function sanitizePatch(raw: unknown): SyntiPatch {
  const r = isRecord(raw) ? raw : {};
  const layers = Array.isArray(r.layers) ? r.layers.slice(0, MAX_LAYERS).map(sanitizeLayer) : [];
  const routes = Array.isArray(r.routes) ? r.routes : [];
  return {
    ...numbers(PATCH_PARAMS, r),
    name: typeof r.name === 'string' && r.name ? r.name.slice(0, 40) : 'Eigener Klang',
    mono: r.mono === true,
    layers: layers.length > 0 ? layers : [sanitizeLayer({})],
    routes: Array.from({ length: MAX_ROUTES }, (_, i) => {
      const e = isRecord(routes[i]) ? routes[i] as Record<string, unknown> : null;
      if (!e) return { ...EMPTY_ROUTE };
      const idx = (v: unknown, max: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < max ? v : 0);
      const depth = typeof e.depth === 'number' && Number.isFinite(e.depth) ? Math.max(-1, Math.min(1, e.depth)) : 0;
      return { source: idx(e.source, MOD_SOURCES.length), target: idx(e.target, MOD_TARGETS.length), depth };
    }),
  };
}

type VisibleKey = LayerNumberKey | 'fm' | 'sample' | 'freeze' | 'loop';

/** Welche Regler bei dieser Schicht wirken – nur diese zeigt die Oberfläche. */
export function visibleLayerKeys(l: Pick<SyntiLayer, 'source' | 'shape' | 'unison' | 'filter' | 'envAmt'>, routes: readonly SyntiRoute[] = []): VisibleKey[] {
  const keys: VisibleKey[] = ['level', 'pan', 'octave', 'semi', 'fine'];
  if (l.source === 'va') { keys.push('shape', 'unison'); if (l.shape === 3) keys.push('pw'); }
  if (l.source === 'wave') keys.push('wave', 'morph', 'unison');
  if ((l.source === 'va' || l.source === 'wave') && l.unison > 1) keys.push('detune', 'spread');
  if (l.source === 'va' || l.source === 'wave') keys.push('sub');
  if (l.source === 'fm') keys.push('fm', 'fmIndex');
  if (l.source === 'grain') keys.push('sample', 'gPos', 'gSize', 'gDensity', 'gSpray', 'gPitch', 'spread', 'freeze');
  if (l.source === 'sample') keys.push('sample', 'loop');
  if (l.source !== 'fm') keys.push('noise');
  keys.push('filter');
  if (l.filter > 0) keys.push('cutoff', 'reso', 'envAmt', 'key');
  if (l.source !== 'fm') keys.push('aA', 'aD', 'aS', 'aR');
  const envelopeUsed = (l.filter > 0 && l.envAmt !== 0) || routes.some((r) => r.source === 4 && r.depth !== 0);
  if (envelopeUsed) keys.push('fA', 'fD', 'fS', 'fR');
  keys.push('vel');
  return keys;
}

/** Regler des ganzen Klangs, die gerade wirken (LFO nur mit Weg, Echo-Zeit nur mit Echo …). */
export function visiblePatchKeys(p: Pick<SyntiPatch, 'routes' | 'delay' | 'reverb'>): PatchNumberKey[] {
  const used = (source: number): boolean => p.routes.some((r) => r.source === source && r.depth !== 0);
  return [
    'gain', 'width', 'glide', 'drive', 'chorus', 'delay', 'reverb',
    ...(p.delay > 0 ? ['delayTime', 'delayFb'] as const : []),
    ...(p.reverb > 0 ? ['reverbSize'] as const : []),
    ...(used(1) ? ['lfo1Shape', 'lfo1Rate'] as const : []),
    ...(used(2) ? ['lfo2Shape', 'lfo2Rate'] as const : []),
    ...(used(3) ? ['modA', 'modD'] as const : []),
  ];
}
