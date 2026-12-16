/**
 * audioMONASTRY · VisualMONK – V8.5 Farbpalette aus Tonart oder Cover
 * ===================================================================
 * Die Palette gilt für alle Effekte (Effektkette `u_pal`, Farbton der Basisstufe) und kommt aus
 *  - der Tonart des Tracks (Camelot-Rad → Farbkreis: Nachbartonarten = Nachbarfarben; A/Moll dunkler und kühler,
 *    B/Dur heller und gesättigter), oder
 *  - der Durchschnittsfarbe von Cover/Bild, wenn keine Tonart bekannt ist.
 * Die Anordnung der Begleitfarben (analog/Triade/Split-Komplement) ist geseedet. Rein, einmal je Track berechnet.
 */
import { clamp01, hash01 } from './visRng';
import type { VisualPreset } from './types';

type Rgb = readonly [number, number, number];

export interface DerivedPalette {
  colors: Rgb[];
  hueBase: number;
  source: 'key' | 'cover';
}

// Camelot je Grundton (Index 0 = C); gleiche Tabellen wie `mixer/deckKey.ts` (dort an Worklets gebunden, hier nicht importierbar).
const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_TO_SHARP: Record<string, string> = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };

export interface KeyInfo {
  num: number;
  minor: boolean;
}

/** „8A", „8b", „Am", „C#m", „Bb" → Camelot; sonst null. */
export function parseKey(value: string | null | undefined): KeyInfo | null {
  const text = (value ?? '').trim();
  const cam = /^(\d{1,2})\s*([AaBb])$/.exec(text);
  if (cam) {
    const num = Number(cam[1]);
    return num >= 1 && num <= 12 ? { num, minor: cam[2].toUpperCase() === 'A' } : null;
  }
  const name = /^([A-Ga-g])([#b]?)\s*(m|min|minor|maj|major)?$/.exec(text);
  if (!name) return null;
  let root = name[1].toUpperCase() + (name[2] ?? '');
  root = FLAT_TO_SHARP[root] ?? root;
  const idx = NOTES.indexOf(root);
  if (idx < 0) return null;
  const minor = name[3] === 'm' || name[3] === 'min' || name[3] === 'minor';
  const camelot = (minor ? CAMELOT_MINOR : CAMELOT_MAJOR)[idx];
  return { num: Number(camelot.slice(0, -1)), minor };
}

/** Camelot-Nummer → Farbton in Grad (12 Schritte à 30°). */
export function keyHue(key: KeyInfo): number {
  return ((key.num - 1) * 30) % 360;
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hh = (((h % 360) + 360) % 360) / 60;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = hh < 1 ? [c, x, 0] : hh < 2 ? [x, c, 0] : hh < 3 ? [0, c, x] : hh < 4 ? [0, x, c] : hh < 5 ? [x, 0, c] : [c, 0, x];
  return [r + m, g + m, b + m];
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 1e-6) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(((h * 60) % 360) + 360) % 360, s, l];
}

/**
 * Durchschnittsfarbe aus RGBA-Pixeln (`stride` = Abstand der Stichproben in Pixeln). Fast schwarze/weiße und
 * durchsichtige Pixel zählen nicht. `null`, wenn nichts Brauchbares übrig bleibt.
 */
export function averageRgb(data: ArrayLike<number>, stride = 1): Rgb | null {
  let r = 0, g = 0, b = 0, n = 0;
  const step = Math.max(1, Math.floor(stride)) * 4;
  for (let i = 0; i + 3 < data.length; i += step) {
    if (data[i + 3] < 128) continue;
    const lum = (data[i] + data[i + 1] + data[i + 2]) / 765;
    if (lum < 0.06 || lum > 0.96) continue;
    r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1;
  }
  return n > 0 ? [r / n / 255, g / n / 255, b / n / 255] : null;
}

/** Paletten-Schema geseedet: 0 analog, 1 Triade, 2 Split-Komplement. */
function offsets(seed: number, salt: string): [number, number, number] {
  const r = hash01(seed, `pal|${salt}`);
  return r < 0.34 ? [28, -28, 180] : r < 0.67 ? [120, 240, 60] : [150, 210, 30];
}

/** Vier Farben um einen Grundton; `minor` = dunkler/kühler. */
export function paletteAround(hue: number, minor: boolean, seed: number, salt = ''): Rgb[] {
  const s = minor ? 0.62 : 0.8;
  const l = minor ? 0.46 : 0.56;
  const [a, b, c] = offsets(seed, salt + hue);
  return [
    hslToRgb(hue, s, l),
    hslToRgb(hue + a, s * 0.95, l + 0.04),
    hslToRgb(hue + b, s * 0.9, l - 0.04),
    hslToRgb(hue + c, s * 0.8, l + 0.08),
  ];
}

/** Palette aus Tonart und/oder Cover; `null`, wenn keine Quelle brauchbar ist (dann bleibt das Preset). */
export function derivePalette(opts: { seed: number; key?: string | null; cover?: Rgb | null }): DerivedPalette | null {
  const key = parseKey(opts.key);
  if (key) {
    const hue = keyHue(key);
    const colors = paletteAround(hue, key.minor, opts.seed, 'key');
    if (opts.cover) colors[3] = opts.cover.map((v) => clamp01(v)) as unknown as Rgb;
    return { colors, hueBase: hue, source: 'key' };
  }
  if (opts.cover) {
    const [h, s, l] = rgbToHsl(opts.cover[0], opts.cover[1], opts.cover[2]);
    if (s < 0.08) return null; // Grau trägt keinen Farbton
    return { colors: paletteAround(h, l < 0.45, opts.seed, 'cover'), hueBase: h, source: 'cover' };
  }
  return null;
}

/** Preset mit der abgeleiteten Palette; das Original bleibt unverändert. Einmal je Track, nicht je Frame. */
export function applyPalette(preset: VisualPreset, palette: DerivedPalette | null): VisualPreset {
  if (!palette) return preset;
  return { ...preset, palette: { colors: palette.colors, hueBase: palette.hueBase } };
}
