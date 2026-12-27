/**
 * eqMONK · pegelgleicher A/B-Vergleich und Delta-Solo (TODO 2.4 C1)
 * =================================================================
 * Reine Funktionen ohne React/DOM. Die Lautheit kommt aus der vorhandenen
 * LUFS-Messung des V2-Sinks (`readMeterValues().lufsS`, BS.1770 Short-term).
 * Der Ausgleich ist ein eigener Vergleichs-Pegel im lokalen Monitor
 * (`audioEngine.setEqCompare`) – nie der gespeicherte Vorpegel `preampDb`,
 * nie Teil der Session-Settings, nie im Backend-Main.
 */
import { EQ_BANDS, EQ_BAND_COUNT, EQ_DEFAULT_SLOPE, isEqBandType, resolveEqDesign, type EqDesign, sanitizeEqChannelMode, sanitizeEqSlope, type EqBandType, type EqChannelMode } from '../../shared/eqBands';

/** Grenze des Lautheitsausgleichs (dB). */
const EQ_COMPARE_MAX_DB = 12;
/** Unterhalb gilt die Messung als Stille (V2Meters liefert −70 bei Stille). */
const EQ_COMPARE_SILENCE_LUFS = -69;

const valid = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > EQ_COMPARE_SILENCE_LUFS;

/**
 * Ausgleich (dB), damit ein Slot mit `lufs` so laut spielt wie die Referenz
 * `refLufs`; auf ±12 dB begrenzt, 0 bei fehlender/stiller Messung.
 */
export function eqCompareGainDb(refLufs: number | null | undefined, lufs: number | null | undefined): number {
  if (!valid(refLufs) || !valid(lufs)) return 0;
  const d = refLufs - lufs;
  const c = Math.max(-EQ_COMPARE_MAX_DB, Math.min(EQ_COMPARE_MAX_DB, d));
  return Math.round(c * 10) / 10 || 0;
}

/**
 * Gemessene Lautheit ohne den gerade aktiven Ausgleich (der Messpunkt liegt
 * hinter dem Vergleichs-Pegel).
 */
function eqUncompensatedLufs(meteredLufs: number, appliedGainDb: number): number | null {
  if (!valid(meteredLufs)) return null;
  return meteredLufs - (Number.isFinite(appliedGainDb) ? appliedGainDb : 0);
}

/**
 * LUFS-S mittelt die letzten 3 s. Kurz nach einem A/B-Wechsel steckt darin noch die
 * andere Seite, kurz nach einer Pegeländerung noch der alte Ausgleich; wer dann rechnet,
 * regelt gegen die eigene Verzögerung und pendelt. `push` je Messung mit dem gerade
 * aktiven Ausgleich aufrufen: null, bis das Fenster nur noch diese Seite enthält, danach
 * der im Fenster wirksame Ausgleich (dB, Leistungsmittel). Je A/B-Wechsel neu anlegen.
 */
export class CompareWindow {
  private readonly energy: number[] = [];
  private readonly size: number;
  /** 0,5 s Reserve: Laufzeit bis zum Messpunkt und Zeitgeber-Streuung. */
  constructor(private readonly tickMs: number) { this.size = Math.ceil(3000 / tickMs); }

  push(appliedGainDb: number): number | null {
    this.energy.push(Math.pow(10, appliedGainDb / 10));
    const need = this.size + Math.ceil(500 / this.tickMs);
    if (this.energy.length > need) this.energy.shift();
    if (this.energy.length < need) return null;
    let sum = 0;
    for (let i = need - this.size; i < need; i++) sum += this.energy[i];
    return 10 * Math.log10(sum / this.size);
  }
}

export type EqAbSlot = 'A' | 'B';

/**
 * Hält je Slot die zuletzt gemessene Lautheit (ohne Ausgleich). Referenz ist A;
 * B wird auf A gezogen. A selbst spielt unverändert (Ausgleich 0).
 */
export class EqLevelMatch {
  private readonly lufs: Record<EqAbSlot, number | null> = { A: null, B: null };

  record(slot: EqAbSlot, meteredLufs: number, appliedGainDb: number): void {
    const v = eqUncompensatedLufs(meteredLufs, appliedGainDb);
    if (v !== null) this.lufs[slot] = v;
  }

  measured(slot: EqAbSlot): number | null {
    return this.lufs[slot];
  }

  gainFor(slot: EqAbSlot): number {
    return slot === 'A' ? 0 : eqCompareGainDb(this.lufs.A, this.lufs.B);
  }

  reset(): void {
    this.lufs.A = null;
    this.lufs.B = null;
  }
}

/** Schlüssel, die nie in die gespeicherten eqMONK-Settings gehören. */
export const EQ_COMPARE_TRANSIENT_KEYS = ['compareGainDb', 'deltaSolo', 'levelMatch'] as const;

/** eqMONK-Settings, wie sie in die Session geschrieben werden (ohne Vergleich). */
export function eqSessionSettings(s: {
  gains: number[]; qs: number[]; power: boolean; preampDb: number;
  ab: { slot: EqAbSlot; other: EqAbStore | null };
  /** TODO 2.4 C2: Typ/Steilheit je Band (12 Einträge). */
  types?: string[]; slopes?: number[];
  /** TODO 2.4 C3: Kanalmodus je Band (stereo/mid/side/left/right). */
  channels?: string[];
  /** TODO 2.4 C6: Sicherheitsstart (dB, ≤ 0); fehlend/0 = keiner. */
  safeStartDb?: number;
  /** TODO 2.4 C4: Entwurf der Glocken; immer gespeichert; fehlend (alte Sessions) = Standard matched. */
  design?: string;
}): {
  gains: number[]; qs: number[]; power: boolean; preampDb: number;
  ab: { slot: EqAbSlot; other: EqAbStore | null };
  types?: string[]; slopes?: number[]; channels?: string[]; safeStartDb?: number; design: EqDesign;
} {
  const out: ReturnType<typeof eqSessionSettings> = { gains: s.gains, qs: s.qs, power: s.power, preampDb: s.preampDb, ab: s.ab, design: resolveEqDesign(s.design) };
  if (s.types) out.types = s.types;
  if (s.slopes) out.slopes = s.slopes;
  if (s.channels) out.channels = s.channels;
  if (s.safeStartDb) out.safeStartDb = s.safeStartDb;
  return out;
}

/** TODO 2.4 C2 Rest: geparkter A/B-Slot mit Gains, Q, Filtertyp und Steilheit je Band. */
export type EqAbStore = { gains: number[]; qs: number[]; types: EqBandType[]; slopes: number[]; channels: EqChannelMode[] };

/** TODO 2.4 C3: Kanalmodi aus der Session prüfen; fehlend (alte Slots) = Stereo. */
export function eqAbChannels(v: unknown): EqChannelMode[] {
  return EQ_BANDS.map((_, i) => sanitizeEqChannelMode(Array.isArray(v) && v.length === EQ_BAND_COUNT ? v[i] : undefined));
}

/** Typen aus der Session prüfen; fehlend (alte Slots) oder ungültig = SSOT-Standard. */
export function eqAbTypes(v: unknown): EqBandType[] {
  return EQ_BANDS.map((b, i) => (Array.isArray(v) && v.length === EQ_BAND_COUNT && isEqBandType(v[i]) ? v[i] as EqBandType : b.type));
}

/** Steilheiten aus der Session prüfen; fehlend (alte Slots) = Standardsteilheit. */
export function eqAbSlopes(v: unknown): number[] {
  return EQ_BANDS.map((_, i) => (Array.isArray(v) && v.length === EQ_BAND_COUNT ? sanitizeEqSlope(v[i]) : EQ_DEFAULT_SLOPE));
}

/** A/B-Wechsel: aktuellen Stand parken, anderen laden (erster Wechsel = Kopie). */
export function swapEqAbSlots(current: EqAbStore, other: EqAbStore | null): { park: EqAbStore; load: EqAbStore } {
  return { park: current, load: other ?? current };
}
