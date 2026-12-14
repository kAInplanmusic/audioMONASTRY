/**
 * masterMONK · Zielprofile, Vorschlag und pegelgleicher A/B (TODO J6)
 * ===================================================================
 * Reine Funktionen/Klassen ohne React/DOM.
 *
 * Profile (setzen `target_loudness` + `limiter_threshold` = True-Peak-Ceiling):
 *  - Streaming: −14 LUFS integriert, −1 dBTP (übliche Normalisierung der großen
 *    Streamingdienste; −1 dBTP lässt Reserve für verlustbehaftete Kodierung).
 *  - Club: −8 LUFS integriert, −0,3 dBTP. Begründung: Club-/DJ-Masters liegen
 *    praxisüblich bei etwa −9…−6 LUFS; −8 ist laut genug für den Wechsel
 *    zwischen kommerziellen Tracks, lässt aber noch Transienten. −0,3 dBTP
 *    statt 0, weil die Wiedergabe meist unkomprimiert (WAV/AIFF) erfolgt, aber
 *    D/A-Wandler und Resampling auf dem DJ-Player Inter-Sample-Peaks erzeugen.
 *  - Eigenes: Ziel und Ceiling bleiben frei einstellbar.
 *
 * Der A/B-Vergleich ist rein lokal: A = Mastering überbrückt, B = gemastert;
 * A wird auf die gemessene Lautheit von B gezogen, damit „lauter“ nicht als
 * „besser“ gehört wird. Der Ausgleich steckt nie in Settings/Main/Backend.
 */

export type MasterProfileKey = 'streaming' | 'club' | 'custom';

export const MASTER_PROFILES: Readonly<Record<MasterProfileKey, { name: string; target_loudness: number | null; limiter_threshold: number | null }>> = {
  streaming: { name: 'Streaming', target_loudness: -14, limiter_threshold: -1 },
  club: { name: 'Club', target_loudness: -8, limiter_threshold: -0.3 },
  custom: { name: 'Eigenes', target_loudness: null, limiter_threshold: null },
};

export function isMasterProfileKey(v: unknown): v is MasterProfileKey {
  return v === 'streaming' || v === 'club' || v === 'custom';
}

/** Gespeichertes Profil lesen; fehlend/ungültig (alte Stände) = Eigenes. */
export function masterProfileKey(v: unknown): MasterProfileKey {
  return isMasterProfileKey(v) ? v : 'custom';
}

/**
 * Mastering-Werte mit Profil: Streaming/Club überschreiben Ziel und Ceiling,
 * Eigenes lässt sie unverändert.
 */
export function applyMasterProfile<T extends { target_loudness: number; limiter_threshold: number }>(me: T, profile: MasterProfileKey): T {
  const p = MASTER_PROFILES[profile];
  if (p.target_loudness === null || p.limiter_threshold === null) return me;
  return { ...me, target_loudness: p.target_loudness, limiter_threshold: p.limiter_threshold };
}

/** Unterhalb gilt eine Messung als Stille. */
export const MASTER_SILENCE_LUFS = -69;
/** Grenze des A/B-Ausgleichs (dB). */
export const MASTER_COMPARE_MAX_DB = 12;

const valid = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > MASTER_SILENCE_LUFS;

/** Nötige Pegeländerung (dB, 0,1 gerundet) von der Messung zum Ziel; null ohne Messung. */
export function masterSuggestionDb(integratedLufs: number | null | undefined, targetLufs: number): number | null {
  if (!valid(integratedLufs) || !Number.isFinite(targetLufs)) return null;
  return Math.round((targetLufs - integratedLufs) * 10) / 10 || 0;
}

/** Anzeige „Vorschlag: +2,1 dB“ (deutsches Komma, Vorzeichen immer). */
export function formatMasterSuggestion(db: number | null): string {
  if (db === null) return 'Vorschlag: – (keine Messung)';
  const sign = db > 0 ? '+' : db < 0 ? '−' : '±';
  return `Vorschlag: ${sign}${Math.abs(db).toFixed(1).replace('.', ',')} dB`;
}

/**
 * Integrierte Lautheit (BS.1770-4-Gating: absolut −70 LUFS, relativ −10 LU)
 * aus regelmäßig gelesenen Momentary-Werten (400 ms). Fester Histogrammspeicher.
 */
export class IntegratedLoudness {
  private static readonly MIN = -70;
  private readonly hist = new Float64Array(800); // 0,1-LU-Klassen −70…+10
  private count = 0;

  add(momentaryLufs: number): void {
    if (!Number.isFinite(momentaryLufs) || momentaryLufs <= IntegratedLoudness.MIN) return;
    const bin = Math.min(this.hist.length - 1, Math.floor((momentaryLufs - IntegratedLoudness.MIN) * 10));
    this.hist[bin] += 1;
    this.count += 1;
  }

  private mean(fromBin: number): number {
    let e = 0;
    let n = 0;
    for (let b = Math.max(0, fromBin); b < this.hist.length; b++) {
      const c = this.hist[b];
      if (c === 0) continue;
      const l = IntegratedLoudness.MIN + (b + 0.5) / 10;
      e += c * Math.pow(10, (l + 0.691) / 10);
      n += c;
    }
    return n > 0 ? -0.691 + 10 * Math.log10(e / n) : Number.NEGATIVE_INFINITY;
  }

  get value(): number | null {
    if (this.count === 0) return null;
    const rel = this.mean(0) - 10;
    const v = this.mean(Math.ceil((rel - IntegratedLoudness.MIN) * 10));
    return Number.isFinite(v) ? v : null;
  }

  reset(): void {
    this.hist.fill(0);
    this.count = 0;
  }
}

export type MasterAbSlot = 'A' | 'B';

/**
 * Hält je Slot die zuletzt gemessene Lautheit ohne Ausgleich (der Messpunkt
 * liegt hinter dem Vergleichs-Pegel). Referenz ist B (gemastert); A wird
 * angeglichen, B spielt unverändert.
 */
export class MasterLevelMatch {
  private readonly lufs: Record<MasterAbSlot, number | null> = { A: null, B: null };

  record(slot: MasterAbSlot, meteredLufs: number, appliedGainDb: number): void {
    if (!valid(meteredLufs)) return;
    this.lufs[slot] = meteredLufs - (Number.isFinite(appliedGainDb) ? appliedGainDb : 0);
  }

  measured(slot: MasterAbSlot): number | null {
    return this.lufs[slot];
  }

  gainFor(slot: MasterAbSlot): number {
    if (slot === 'B') return 0;
    const a = this.lufs.A;
    const b = this.lufs.B;
    if (!valid(a) || !valid(b)) return 0;
    const c = Math.max(-MASTER_COMPARE_MAX_DB, Math.min(MASTER_COMPARE_MAX_DB, b - a));
    return Math.round(c * 10) / 10 || 0;
  }

  reset(): void {
    this.lufs.A = null;
    this.lufs.B = null;
  }
}
