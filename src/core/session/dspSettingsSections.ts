/**
 * dspMONK-Session-Stand: `dsp.rack` gehört `DspRack` (Filter, Saturator, Kompressor, Limiter),
 * `dsp.backendMain` und Automation liegen daneben. Fehlt der Abschnitt, gelten die alten flachen
 * Schlüssel; geschrieben wird nur noch abschnittsweise.
 */

export const DSP_RACK_SECTION = 'rack';

/** Schlüssel des früheren flachen DspRack-Stands. */
const DSP_RACK_KEYS = [
  'filterOn', 'cutoff', 'resonance', 'satOn', 'drive',
  'compOn', 'compThreshold', 'compRatio', 'compMakeup',
  'limOn', 'limThreshold', 'limRatio', 'limCeiling',
] as const;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function pick(raw: Rec, keys: readonly string[]): Rec | null {
  const out: Rec = {};
  let found = false;
  for (const k of keys) if (Object.hasOwn(raw, k)) { out[k] = raw[k]; found = true; }
  return found ? out : null;
}

/** DspRack-Abschnitt (neu) oder alter flacher Stand. */
export function dspRackSettings(raw: unknown): Rec | null {
  if (!isRec(raw)) return null;
  if (isRec(raw[DSP_RACK_SECTION])) return raw[DSP_RACK_SECTION] as Rec;
  return pick(raw, DSP_RACK_KEYS);
}
