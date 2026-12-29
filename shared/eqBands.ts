/**
 * audioMONASTRY · EQ-Bänder – Single Source of Truth
 * ==================================================
 * Zwei Bandsätze (Betreiber 2026-12-29), nur hier definiert:
 *
 *   - `EQ_BANDS`         eqMONK, 10 Bänder (Oktaven 31,5 Hz – 16 kHz), direkt auf dem Main
 *   - `MASTER_EQ_BANDS`  masterMONK, 15 Bänder (2/3-Oktave 25 Hz – 16 kHz), hat Vorrang:
 *                        ist er an, wird eqMONK umgangen
 *
 * Leser: Backend-Main/PA (server/backendMainProcessors.ts), Monitor
 * (src/core/audio/V2MonitorGraph.ts), Worklet (src/audio/worklets/eqProcessor.ts),
 * Oberflächen, Engine, Adapter und Mastering-Presets. Frequenz, Güte und Typ sind je Band
 * Startwerte. Ohne Bandsatz-Parameter gelten alle Funktionen für eqMONK.
 *
 * Bis 2026-12-29 gab es appweit einen Satz mit 12 Bändern, bis 2026-12-02 in Teilen 36
 * (1/3-Oktave). Solche Stände bildet `toEqBandValues` frequenznächst ab.
 *
 * Keine Abhängigkeiten: die Datei wird ins AudioWorklet gebündelt.
 */

export const EQ_BAND_COUNT = 10;
export const MASTER_EQ_BAND_COUNT = 15;

/**
 * TODO 2.4 C2: Filtertyp je Band. Standard je Band steht in `EQ_BANDS`
 * (lowshelf/peaking/highshelf); alle übrigen Typen sind wählbar.
 * `highpass`/`lowpass` sind die Low-/High-Cuts mit Steilheit (`EQ_CUT_SLOPES`).
 */
export type EqBandType =
  | 'peaking'
  | 'lowshelf'
  | 'highshelf'
  | 'highpass'
  | 'lowpass'
  | 'notch'
  | 'bandpass'
  | 'allpass'
  | 'tilt';

/** Alle wählbaren Bandtypen (Reihenfolge = Auswahlliste der Oberfläche). */
export const EQ_BAND_TYPES: readonly EqBandType[] = Object.freeze([
  'peaking', 'lowshelf', 'highshelf', 'highpass', 'lowpass', 'notch', 'bandpass', 'allpass', 'tilt',
] as EqBandType[]);

/** Typen ohne Gain-Wirkung (Gain-Regler wirkungslos, Band nie „flach“ bei 0 dB). */
export function eqTypeUsesGain(type: EqBandType): boolean {
  return type === 'peaking' || type === 'lowshelf' || type === 'highshelf' || type === 'tilt';
}

/** Steilheiten der Low-/High-Cuts in dB/Okt.: 12 · n als Kaskade aus n Biquads. */
export const EQ_CUT_SLOPES: readonly number[] = Object.freeze([12, 24, 36, 48]);
/** Standard-Steilheit (ein Biquad, wie bisher). */
export const EQ_DEFAULT_SLOPE = 12;
/** Höchstzahl Biquads je Band (48 dB/Okt.); Zustand wird dafür vorab angelegt. */
export const EQ_MAX_CASCADE = 4;

export function isEqBandType(v: unknown): v is EqBandType {
  return typeof v === 'string' && (EQ_BAND_TYPES as readonly string[]).includes(v);
}

/** Steilheit prüfen: nur 12/24/36/48, sonst Standard (12). */
export function sanitizeEqSlope(v: unknown): number {
  return v === 12 || v === 24 || v === 36 || v === 48 ? v : EQ_DEFAULT_SLOPE;
}

/** Biquad-Anzahl eines Bands: Cuts n = Steilheit / 12, sonst 1. */
export function eqStageCount(type: EqBandType, slope: number): number {
  return type === 'highpass' || type === 'lowpass' ? sanitizeEqSlope(slope) / 12 : 1;
}

/**
 * Typ und Steilheit je Band prüfen und nach `outTypes`/
 * `outSlopes` schreiben. Fehlende Liste (`undefined`/`null`) = SSOT-Standard;
 * ungültige Einzelwerte = Standard des Bands. Falsche Länge verwirft den
 * ganzen Satz (`false`, Ausgaben unverändert). Allokationsfrei.
 */
export function sanitizeEqBandShapes(
  types: unknown,
  slopes: unknown,
  outTypes: { length: number; [i: number]: EqBandType },
  outSlopes: { length: number; [i: number]: number },
  bands: readonly EqBandDefault[] = EQ_BANDS,
): boolean {
  const n = bands.length;
  const t = types == null ? null : (types as ArrayLike<unknown>);
  const s = slopes == null ? null : (slopes as ArrayLike<unknown>);
  if (t && (typeof t !== 'object' || t.length !== n)) return false;
  if (s && (typeof s !== 'object' || s.length !== n)) return false;
  if (outTypes.length < n || outSlopes.length < n) return false;
  for (let i = 0; i < n; i++) {
    const v = t ? t[i] : undefined;
    outTypes[i] = isEqBandType(v) ? v : bands[i].type;
    outSlopes[i] = sanitizeEqSlope(s ? s[i] : undefined);
  }
  return true;
}

/**
 * TODO 2.4 C3: Kanalmodus je Band. `stereo` (Standard) filtert L und R getrennt
 * wie bisher; `mid`/`side` filtern nur M = (L+R)/2 bzw. S = (L−R)/2,
 * `left`/`right` nur einen Kanal. Rechnung: `shared/eqMath.ts` (`eqChannelIn`/`eqChannelOut`).
 */
export type EqChannelMode = 'stereo' | 'mid' | 'side' | 'left' | 'right';

/** Reihenfolge = Code im Audio-Pfad (0 = stereo) und Auswahlliste der Oberfläche. */
export const EQ_CHANNEL_MODES: readonly EqChannelMode[] = Object.freeze(['stereo', 'mid', 'side', 'left', 'right'] as EqChannelMode[]);
export const EQ_DEFAULT_CHANNEL_MODE: EqChannelMode = 'stereo';

export function isEqChannelMode(v: unknown): v is EqChannelMode {
  return typeof v === 'string' && (EQ_CHANNEL_MODES as readonly string[]).includes(v);
}

/** Kanalmodus prüfen; ungültig = `stereo`. */
export function sanitizeEqChannelMode(v: unknown): EqChannelMode {
  return isEqChannelMode(v) ? v : EQ_DEFAULT_CHANNEL_MODE;
}

/**
 * Kanalmodi aller Bänder nach `out` schreiben. Fehlende Liste = alle `stereo`,
 * ungültige Einzelwerte = `stereo`, falsche Länge = `false` (Ausgabe unverändert).
 * Allokationsfrei.
 */
export function sanitizeEqChannelModes(modes: unknown, out: { length: number; [i: number]: EqChannelMode }, n: number = EQ_BAND_COUNT): boolean {
  const m = modes == null ? null : (modes as ArrayLike<unknown>);
  if (m && (typeof m !== 'object' || m.length !== n)) return false;
  if (out.length < n) return false;
  for (let i = 0; i < n; i++) out[i] = sanitizeEqChannelMode(m ? m[i] : undefined);
  return true;
}

export interface EqBandDefault {
  readonly freq: number;
  readonly q: number;
  readonly type: EqBandType;
}

/** eqMONK: 10 Bänder im Oktavabstand. Güte 1,41 = eine Oktave Breite. */
export const EQ_BANDS: readonly EqBandDefault[] = Object.freeze(
  [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((freq) => Object.freeze({ freq, q: 1.41, type: 'peaking' as const })),
);

/** masterMONK: 15 Bänder im 2/3-Oktav-Abstand. Güte 2,15 = 2/3 Oktave Breite. */
export const MASTER_EQ_BANDS: readonly EqBandDefault[] = Object.freeze(
  [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000].map((freq) => Object.freeze({ freq, q: 2.15, type: 'peaking' as const })),
);

/**
 * TODO 2.4 C4 (Betreiber 2026-12-15: matched wird Standard, wo genauer): Entwurf der
 * Glocken. `'matched'` (Vicanek) gilt fuer `peaking`; Shelves, Pässe und Notch bleiben
 * RBJ, da es fuer sie keinen matched-Entwurf gibt (Shelf-Abweichung bei 96 kHz bis
 * 12 kHz < 0,5 dB, `tests/eqCrampingC4.test.ts`). RBJ bleibt per Schalter waehlbar.
 */
export type EqDesign = 'rbj' | 'matched';
export const EQ_DEFAULT_DESIGN: EqDesign = 'matched';
/** Fehlend/ungueltig = Standard (`matched`); nur ausdruecklich gespeichertes `'rbj'` bleibt RBJ. */
export function resolveEqDesign(v: unknown): EqDesign {
  return v === 'rbj' ? 'rbj' : EQ_DEFAULT_DESIGN;
}

/** Gain-Grenzen je Band (dB), überall gleich. */
export const EQ_GAIN_MIN_DB = -24;
export const EQ_GAIN_MAX_DB = 24;

/** Frequenz des früheren 36-Band-Rasters (1/3-Oktave 20 Hz – 20 kHz). */
export function legacyThirdOctaveFreq(index: number): number {
  return Math.round(20 * Math.pow(10, (index * 3) / 35));
}

const LEGACY_BAND_COUNT = 36;
/** Frequenzen des gemeinsamen 12er-Satzes (2026-12-02 bis 2026-12-29). */
const LEGACY_12_FREQS: readonly number[] = Object.freeze([40, 80, 150, 300, 500, 1000, 2500, 4000, 8000, 12000, 16000, 20000]);

/**
 * Bandwerte (Gain) auf den Bandsatz bringen.
 *  - passende Anzahl: übernommen (nicht-finite Werte -> `fill`)
 *  - 12 oder 36 Werte (alter Stand): je Band der Wert des frequenznächsten Altbands
 *  - alles andere: `fill` für alle Bänder
 */
export function toEqBandValues(values: unknown, fill: number, bands: readonly EqBandDefault[] = EQ_BANDS): number[] {
  const n = Array.isArray(values) ? values.length : 0;
  const nums = Array.isArray(values) ? values.map((v) => {
    const x = Number(v);
    return Number.isFinite(x) ? x : fill;
  }) : [];
  if (n > 0 && n === bands.length) return nums;
  if (n !== LEGACY_BAND_COUNT && n !== LEGACY_12_FREQS.length) return bands.map(() => fill);
  const freqOf = (i: number): number => (n === LEGACY_BAND_COUNT ? legacyThirdOctaveFreq(i) : LEGACY_12_FREQS[i]);
  return bands.map((band) => {
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < n; i++) {
      const distance = Math.abs(Math.log(freqOf(i) / band.freq));
      if (distance < bestDistance) { bestDistance = distance; best = i; }
    }
    return nums[best];
  });
}

/** Güten auf den Bandsatz bringen; alte 12er-/36er-Güten passten zu anderen Abständen und fallen auf den Standard. */
export function toEqBandQs(values: unknown, bands: readonly EqBandDefault[] = EQ_BANDS): number[] {
  const src = Array.isArray(values) && values.length === bands.length ? values : null;
  return bands.map((band, i) => {
    const q = src ? Number(src[i]) : Number.NaN;
    return Number.isFinite(q) && q > 0 ? q : band.q;
  });
}

/** Länge eines gespeicherten Gain-Satzes, den `toEqBandValues` übernimmt (aktuell oder alt). */
export function isEqBandSet(values: unknown, bands: readonly EqBandDefault[] = EQ_BANDS): values is unknown[] {
  return Array.isArray(values) && (values.length === bands.length || values.length === LEGACY_12_FREQS.length || values.length === LEGACY_BAND_COUNT);
}

/**
 * Prüft die Band-Gains (dB) für den Haupt-EQ (`master-eq-bands`) und schreibt
 * sie geklemmt auf ±24 dB nach `out`. Falsche Länge oder ein nicht-finiter
 * Wert verwirft den ganzen Satz (Rückgabe `false`, `out` unverändert).
 * Allokationsfrei, damit auch der Worklet-Nachrichtenpfad es nutzen kann.
 */
export function sanitizeEqBandGains(
  gains: unknown,
  out: { length: number; [i: number]: number },
  n: number = EQ_BAND_COUNT,
): boolean {
  if (gains == null || typeof gains !== 'object') return false;
  const src = gains as ArrayLike<unknown>;
  if (src.length !== n || out.length < n) return false;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  }
  for (let i = 0; i < n; i++) {
    const v = src[i] as number;
    out[i] = v < EQ_GAIN_MIN_DB ? EQ_GAIN_MIN_DB : v > EQ_GAIN_MAX_DB ? EQ_GAIN_MAX_DB : v;
  }
  return true;
}

/**
 * TODO 2.4 B3: Vorpegel (Preamp) des EQ in dB, nur Absenkung. Einzige Quelle
 * der Grenzen für Oberfläche, Engine (`master-eq-bands`) und Bounce-Adapter.
 */
export const EQ_PREAMP_MIN_DB = -24;
export const EQ_PREAMP_MAX_DB = 0;

/** Vorpegel prüfen: nicht endlich/kein Zahlwert → 0 dB, sonst auf [−24, 0] dB geklemmt. */
export function sanitizeEqPreampDb(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return v < EQ_PREAMP_MIN_DB ? EQ_PREAMP_MIN_DB : v > EQ_PREAMP_MAX_DB ? EQ_PREAMP_MAX_DB : v;
}

/**
 * TODO 2.4 C6: Sicherheitsstart. Beim Laden fremder Presets/Messungen wird der
 * EQ-Ausgang um den Überschuss abgesenkt, bis der Halter bestätigt. Der Wert ist
 * Session-State wie `preampDb` (nur Halter/gültige Delegation schreiben) und wirkt
 * auf Backend-Main und Monitor identisch als zusätzlicher Vorpegel (gerampt im
 * `ParametricEqNode`, kein Klick). Bereich [−24, 0] dB; 0 = kein Sicherheitsstart.
 */
export const EQ_SAFE_START_MIN_DB = -24;

/** Sicherheitsstart prüfen: nicht endlich/kein Zahlwert → 0 dB, sonst auf [−24, 0] dB geklemmt. */
export function sanitizeEqSafeStartDb(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return v < EQ_SAFE_START_MIN_DB ? EQ_SAFE_START_MIN_DB : v > 0 ? 0 : v;
}

/**
 * Wirksamer Vorpegel = Vorpegel + Sicherheitsstart, auf die Vorpegel-Grenze
 * [−24, 0] dB geklemmt – derselbe Wert wie im Monitor (`setMasterEqBands`).
 */
export function eqEffectivePreampDb(preampDb: unknown, safeStartDb: unknown): number {
  return sanitizeEqPreampDb(sanitizeEqPreampDb(preampDb) + sanitizeEqSafeStartDb(safeStartDb));
}
