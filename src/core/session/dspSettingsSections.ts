/**
 * H1–H4 Rest: dspMONK-Session-Stand in getrennten Abschnitten.
 *
 * Vorher schrieben `DSPTerminal` (`{power, autoParams, dynamics, engine}`) und `DspRack`
 * (flacher Stand `filterOn`, `cutoff`, …) beide den GANZEN `dsp`-Eintrag und löschten sich
 * gegenseitig die Werte. Jetzt:
 *   dsp.terminal  – DSPTerminal (Worklet-Automation, Dynamik, Engine, Power)
 *   dsp.rack      – DspRack (Filter, Saturator, Kompressor, Limiter)
 *   dsp.backendMain / automation bleiben unverändert.
 * Migration: fehlt ein Abschnitt, werden die alten Top-Level-Schlüssel derselben Form
 * übernommen (kein Datenverlust bei bestehenden Sessions); geschrieben wird nur noch
 * abschnittsweise, alte Schlüssel bleiben bis dahin unangetastet liegen.
 */

export const DSP_TERMINAL_SECTION = 'terminal';
export const DSP_RACK_SECTION = 'rack';

/** Schlüssel des früheren flachen DspRack-Stands. */
export const DSP_RACK_KEYS = [
  'filterOn', 'cutoff', 'resonance', 'satOn', 'drive',
  'compOn', 'compThreshold', 'compRatio', 'compMakeup',
  'limOn', 'limThreshold', 'limRatio', 'limCeiling',
] as const;

/** Schlüssel des früheren DSPTerminal-Stands. */
export const DSP_TERMINAL_KEYS = ['power', 'autoParams', 'dynamics', 'engine'] as const;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function pick(raw: Rec, keys: readonly string[]): Rec | null {
  const out: Rec = {};
  let found = false;
  for (const k of keys) if (Object.hasOwn(raw, k)) { out[k] = raw[k]; found = true; }
  return found ? out : null;
}

/** DSPTerminal-Abschnitt (neu) oder alter Top-Level-Stand. */
export function dspTerminalSettings(raw: unknown): Rec | null {
  if (!isRec(raw)) return null;
  if (isRec(raw[DSP_TERMINAL_SECTION])) return raw[DSP_TERMINAL_SECTION] as Rec;
  return pick(raw, DSP_TERMINAL_KEYS);
}

/** DspRack-Abschnitt (neu) oder alter flacher Stand. */
export function dspRackSettings(raw: unknown): Rec | null {
  if (!isRec(raw)) return null;
  if (isRec(raw[DSP_RACK_SECTION])) return raw[DSP_RACK_SECTION] as Rec;
  return pick(raw, DSP_RACK_KEYS);
}
