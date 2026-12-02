import { EQ_BAND_COUNT, EQ_BANDS } from '../../../shared/eqBands';

/** ControlBus-Ereignis: ein Direktbefehl hat die Gains des eqMONK geändert (Terminal zieht nach). */
export const EQ_GAINS_CHANGED_EVENT = 'monk:eq-gains-changed';

/** Grenze der Fader im eqMONK-Terminal (dB). Der Backend-Master nutzt die SSOT-Grenze ±24 dB. */
export const EQ_PLUGIN_GAIN_LIMIT_DB = 12;

/** 12 SSOT-Bänder mit den übergebenen Gains/Q (Frequenz und Typ kommen aus `shared/eqBands.ts`). */
export function eqPluginBands(gains: readonly number[], qs: readonly number[]) {
  return EQ_BANDS.map(({ freq, q, type }, index) => ({
    freq, gain: Number.isFinite(gains[index]) ? gains[index] : 0, q: Number.isFinite(qs[index]) ? qs[index] : q, type,
  }));
}

/**
 * Verschiebt die Gains der Bänder `first-last` (1-basiert, z. B. "1-3") um `delta` dB und klemmt auf ±`limit`.
 * Wirft bei ungültigem Bereich oder einer Änderung außerhalb 0,1–12 dB.
 */
export function shiftEqGains(gains: readonly number[], range: string, delta: number,
  bandCount: number = EQ_BAND_COUNT, limit: number = EQ_PLUGIN_GAIN_LIMIT_DB): number[] {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(range);
  const first = Number(match?.[1]);
  const last = Number(match?.[2]);
  if (!match || first < 1 || last < first || last > bandCount
      || !Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 12) {
    throw new Error(`EQ erwartet Band 1–${bandCount} und eine Änderung von 0,1–12 dB.`);
  }
  return Array.from({ length: bandCount }, (_, index) => {
    const gain = Number.isFinite(gains[index]) ? gains[index] : 0;
    if (index + 1 < first || index + 1 > last) return gain;
    return Math.max(-limit, Math.min(limit, Math.round((gain + delta) * 10) / 10));
  });
}
