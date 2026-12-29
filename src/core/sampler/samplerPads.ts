/**
 * syntisamplerMONK · Pads des Samplers
 * ====================================
 * Zwei Bänke mit je 16 Pads. Ein Pad hat einen Klang (URL aus der Bibliothek),
 * einen Ausschnitt (`start`/`end`, z. B. ein Slice), eine Schleife im Ausschnitt,
 * Rückwärtslauf, Tonhöhe, Pegel und Panorama. Alles gehört zum Session-Stand –
 * wer das Plugin übernimmt, hat dieselben Pads.
 *
 * Reine Funktionen ohne DOM/Engine.
 */
export type SamplerBank = 'A' | 'B';
export const SAMPLER_BANKS: readonly SamplerBank[] = ['A', 'B'];
export const PAD_COUNT = 16;

/** Farbe je Pad-Nummer (unabhängig von der Bank). */
export const PAD_COLORS: readonly string[] = [
  '#f43f5e', '#fb7185', '#f97316', '#fbbf24',
  '#84cc16', '#22c55e', '#14b8a6', '#06b6d4',
  '#0ea5e9', '#3b82f6', '#6366f1', '#a855f7',
  '#d946ef', '#ec4899', '#f472b6', '#fb923c',
];

export interface SamplerPad {
  name: string;
  /** Klang des Pads; leer = Pad frei. */
  url?: string;
  /** Kennung in der Bibliothek: eine frische Aufnahme bekommt darüber ihre Server-Adresse. */
  sampleId?: string;
  seconds?: number;
  bpm?: number;
  key?: string;
  /** Ausschnitt 0..1 im Klang. */
  start: number;
  end: number;
  loop: boolean;
  /** Schleife 0..1 im Klang, innerhalb des Ausschnitts. */
  loopStart: number;
  loopEnd: number;
  /** Überblendung der Schleife in ms. */
  cross: number;
  reverse: boolean;
  /** Halbtöne. */
  pitch: number;
  level: number;
  pan: number;
}

export type PadsByBank = Record<SamplerBank, SamplerPad[]>;

/** Kürzester Ausschnitt bzw. kürzeste Schleife. */
export const MIN_SPAN = 0.001;

export const padName = (index: number): string => `PAD ${String(index + 1).padStart(2, '0')}`;

export const emptyPad = (index: number): SamplerPad => ({
  name: padName(index), start: 0, end: 1, loop: false, loopStart: 0, loopEnd: 1, cross: 10, reverse: false, pitch: 0, level: 0.9, pan: 0,
});

const emptyPads = (): SamplerPad[] => Array.from({ length: PAD_COUNT }, (_, i) => emptyPad(i));
export const emptyPadsByBank = (): PadsByBank => ({ A: emptyPads(), B: emptyPads() });

/** Erstes freies Pad (Index) oder -1, wenn alle belegt sind. */
export function firstFreePad(pads: readonly SamplerPad[]): number {
  return pads.findIndex((p) => !p.url);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, min: number, max: number, def: number): number =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def);

/** Beliebige Daten auf ein gültiges Pad bringen; Schleife liegt immer im Ausschnitt. */
export function sanitizePad(raw: unknown, index: number): SamplerPad {
  const base = emptyPad(index);
  if (!isRecord(raw)) return base;
  const start = num(raw.start, 0, 1 - MIN_SPAN, 0);
  const end = num(raw.end, start + MIN_SPAN, 1, 1);
  const loopStart = num(raw.loopStart, start, end - MIN_SPAN, start);
  const loopEnd = num(raw.loopEnd, loopStart + MIN_SPAN, end, end);
  const pad: SamplerPad = {
    name: typeof raw.name === 'string' && raw.name ? raw.name.slice(0, 80) : base.name,
    start, end, loop: raw.loop === true, loopStart, loopEnd,
    cross: num(raw.cross, 0, 200, base.cross),
    reverse: raw.reverse === true,
    pitch: Math.round(num(raw.pitch, -24, 24, 0)),
    level: num(raw.level, 0, 1.5, base.level),
    pan: num(raw.pan, -1, 1, 0),
  };
  if (typeof raw.url === 'string' && raw.url) pad.url = raw.url;
  if (typeof raw.sampleId === 'string') pad.sampleId = raw.sampleId;
  if (typeof raw.key === 'string') pad.key = raw.key;
  if (typeof raw.seconds === 'number' && Number.isFinite(raw.seconds)) pad.seconds = raw.seconds;
  if (typeof raw.bpm === 'number' && Number.isFinite(raw.bpm)) pad.bpm = raw.bpm;
  return pad;
}

/** Ändert genau ein Pad einer Bank; alles andere bleibt referenzgleich. */
export function updateBankPad(state: PadsByBank, bank: SamplerBank, index: number, patch: Partial<SamplerPad>): PadsByBank {
  const pads = state[bank];
  if (!pads || index < 0 || index >= pads.length) return state;
  return { ...state, [bank]: pads.map((p, i) => (i === index ? sanitizePad({ ...p, ...patch }, i) : p)) };
}

/** Gespeicherter Stand: `{ A: [...], B: [...] }`; ein einzelnes Array (alte Fassung) gilt für Bank A. */
export function padsFromSettings(saved: unknown): PadsByBank {
  const lists = Array.isArray(saved) ? { A: saved } : isRecord(saved) ? saved : {};
  const read = (list: unknown): SamplerPad[] => emptyPads().map((p, i) => (Array.isArray(list) ? sanitizePad(list[i], i) : p));
  return { A: read((lists as Record<string, unknown>).A), B: read((lists as Record<string, unknown>).B) };
}

/**
 * Verteilt die Slices eines Pads auf dieses und die folgenden Pads. `bounds`
 * sind Grenzen 0..1 im Klang; was hinter Pad 16 läge, entfällt. Jedes Slice ist
 * ein eigenes Pad mit eigenem Muster und eigener Tonhöhe.
 */
export function spreadSlices(state: PadsByBank, bank: SamplerBank, index: number, bounds: readonly number[]): PadsByBank {
  const source = state[bank]?.[index];
  if (!source?.url || bounds.length < 2) return state;
  const base = source.name.replace(/ · \d+$/, '');
  return {
    ...state,
    [bank]: state[bank].map((p, i) => {
      const k = i - index;
      if (k < 0 || k >= bounds.length - 1) return p;
      return sanitizePad({ ...source, name: `${base} · ${k + 1}`, start: bounds[k], end: bounds[k + 1], loopStart: bounds[k], loopEnd: bounds[k + 1] }, i);
    }),
  };
}
