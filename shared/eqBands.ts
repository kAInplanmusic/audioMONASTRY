/**
 * audioMONASTRY · EQ-Bänder – Single Source of Truth (Betreiber 2026-12-02)
 * ========================================================================
 * Der EQ hat appweit genau 12 Bänder. Diese Datei ist die einzige Stelle, an
 * der Anzahl, Standardfrequenzen, Güte und Filtertyp stehen. Alle Schichten
 * lesen von hier:
 *
 *   - Backend-Main / PA      server/backendMainProcessors.ts (MASTER_EQ_BANDS)
 *   - Browser-Worklet        src/audio/worklets/eqProcessor.ts
 *   - eqMONK-Oberfläche      src/components/EQPluginTerminal.tsx
 *   - Engine / Adapter       src/utils/audioEngine.ts, src/plugins/adapters/EqPluginAdapter.ts
 *
 * Die Werte sind die des Backend-EQs, weil die PA ihn hört (Architektur ab
 * v1.0.0: Main-Sound wird im Backend gerendert). Es ist ein parametrischer EQ:
 * Frequenz und Güte sind je Band Startwerte, keine festen Raster.
 *
 * Bis 2026-12-02 führten eqMONK-Oberfläche und Worklet 36 Bänder (1/3-Oktave),
 * Engine und Adapter eine zweite 12er-Liste mit anderen Frequenzen. Gespeicherte
 * 36er-Stände werden über `toEqBandValues` auf die 12 Bänder abgebildet.
 *
 * Keine Abhängigkeiten: die Datei wird ins AudioWorklet gebündelt.
 */

export const EQ_BAND_COUNT = 12;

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
 * Typ und Steilheit je Band (12 Einträge) prüfen und nach `outTypes`/
 * `outSlopes` schreiben. Fehlende Liste (`undefined`/`null`) = SSOT-Standard;
 * ungültige Einzelwerte = Standard des Bands. Falsche Länge verwirft den
 * ganzen Satz (`false`, Ausgaben unverändert). Allokationsfrei.
 */
export function sanitizeEqBandShapes(
  types: unknown,
  slopes: unknown,
  outTypes: { length: number; [i: number]: EqBandType },
  outSlopes: { length: number; [i: number]: number },
): boolean {
  const t = types == null ? null : (types as ArrayLike<unknown>);
  const s = slopes == null ? null : (slopes as ArrayLike<unknown>);
  if (t && (typeof t !== 'object' || t.length !== EQ_BAND_COUNT)) return false;
  if (s && (typeof s !== 'object' || s.length !== EQ_BAND_COUNT)) return false;
  if (outTypes.length < EQ_BAND_COUNT || outSlopes.length < EQ_BAND_COUNT) return false;
  for (let i = 0; i < EQ_BAND_COUNT; i++) {
    const v = t ? t[i] : undefined;
    outTypes[i] = isEqBandType(v) ? v : EQ_BANDS[i].type;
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
 * Kanalmodi aller 12 Bänder nach `out` schreiben. Fehlende Liste = alle `stereo`,
 * ungültige Einzelwerte = `stereo`, falsche Länge = `false` (Ausgabe unverändert).
 * Allokationsfrei.
 */
export function sanitizeEqChannelModes(modes: unknown, out: { length: number; [i: number]: EqChannelMode }): boolean {
  const m = modes == null ? null : (modes as ArrayLike<unknown>);
  if (m && (typeof m !== 'object' || m.length !== EQ_BAND_COUNT)) return false;
  if (out.length < EQ_BAND_COUNT) return false;
  for (let i = 0; i < EQ_BAND_COUNT; i++) out[i] = sanitizeEqChannelMode(m ? m[i] : undefined);
  return true;
}

export interface EqBandDefault {
  readonly freq: number;
  readonly q: number;
  readonly type: EqBandType;
}

/** Die 12 Bänder (Standardtyp je Band; Typ/Steilheit sind je Band einstellbar, TODO 2.4 C2) (masterMONK-Preset "techno_club.tone_shift"). */
export const EQ_BANDS: readonly EqBandDefault[] = Object.freeze([
  { freq: 40, q: 1.5, type: 'lowshelf' },
  { freq: 80, q: 2.0, type: 'peaking' },
  { freq: 150, q: 2.5, type: 'peaking' },
  { freq: 300, q: 2.0, type: 'peaking' },
  { freq: 500, q: 1.0, type: 'peaking' },
  { freq: 1000, q: 1.5, type: 'peaking' },
  { freq: 2500, q: 2.0, type: 'peaking' },
  { freq: 4000, q: 1.5, type: 'peaking' },
  { freq: 8000, q: 1.0, type: 'highshelf' },
  { freq: 12000, q: 1.0, type: 'highshelf' },
  { freq: 16000, q: 1.0, type: 'peaking' },
  { freq: 20000, q: 1.0, type: 'peaking' },
] as const);

/** Gain-Grenzen je Band (dB), überall gleich. */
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

export const EQ_GAIN_MIN_DB = -24;
export const EQ_GAIN_MAX_DB = 24;

/** Frequenz des früheren 36-Band-Rasters (1/3-Oktave 20 Hz – 20 kHz). */
export function legacyThirdOctaveFreq(index: number): number {
  return Math.round(20 * Math.pow(10, (index * 3) / 35));
}

const LEGACY_BAND_COUNT = 36;

/**
 * Bandwerte (Gain oder Q) auf genau 12 Einträge bringen.
 *  - 12 Werte: übernommen (nicht-finite Werte -> `fill`)
 *  - 36 Werte (alter Stand): je SSOT-Band der Wert des frequenznächsten Altbands
 *  - alles andere: `fill` für alle Bänder
 */
export function toEqBandValues(values: unknown, fill: number): number[] {
  if (!Array.isArray(values)) return EQ_BANDS.map(() => fill);
  const nums = values.map((v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fill;
  });
  if (nums.length === EQ_BAND_COUNT) return nums;
  if (nums.length === LEGACY_BAND_COUNT) {
    return EQ_BANDS.map((band) => {
      let best = 0;
      let bestDistance = Infinity;
      for (let i = 0; i < LEGACY_BAND_COUNT; i++) {
        const distance = Math.abs(Math.log(legacyThirdOctaveFreq(i) / band.freq));
        if (distance < bestDistance) {
          bestDistance = distance;
          best = i;
        }
      }
      return nums[best];
    });
  }
  return EQ_BANDS.map(() => fill);
}

/**
 * Prüft 12 Band-Gains (dB) für den Haupt-EQ (`master-eq-bands`) und schreibt
 * sie geklemmt auf ±24 dB nach `out`. Falsche Länge oder ein nicht-finiter
 * Wert verwirft den ganzen Satz (Rückgabe `false`, `out` unverändert).
 * Allokationsfrei, damit auch der Worklet-Nachrichtenpfad es nutzen kann.
 */
export function sanitizeEqBandGains(
  gains: unknown,
  out: { length: number; [i: number]: number },
): boolean {
  if (gains == null || typeof gains !== 'object') return false;
  const src = gains as ArrayLike<unknown>;
  if (src.length !== EQ_BAND_COUNT || out.length < EQ_BAND_COUNT) return false;
  for (let i = 0; i < EQ_BAND_COUNT; i++) {
    const v = src[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  }
  for (let i = 0; i < EQ_BAND_COUNT; i++) {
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
