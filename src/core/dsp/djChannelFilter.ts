/**
 * audioMONASTRY · DJ-Kanalfilter (mixerMONK, ein Regler je Kanal)
 * ================================================================
 * Reglerwert -1..1: Mitte = aus (transparenter Bypass), links Tiefpass,
 * rechts Hochpass – wie am DJ-Mischpult. Reine Mathematik ohne Audio-API:
 * Mapping Reglerwert → Typ/Frequenz und RBJ-Biquad-Koeffizienten (2. Ordnung,
 * Butterworth-Güte). Keine Allokation: Koeffizienten werden in ein vom
 * Aufrufer gehaltenes Objekt geschrieben.
 */

/** Totzone um die Mitte: hier ist das Filter vollständig aus (Bypass). */
export const DJ_FILTER_DEADZONE = 0.02;
/** Tiefpass: Grenzfrequenz am Totzonenrand bzw. am linken Anschlag. */
export const DJ_FILTER_LP_MAX_HZ = 20000;
export const DJ_FILTER_LP_MIN_HZ = 60;
/** Hochpass: Grenzfrequenz am Totzonenrand bzw. am rechten Anschlag. */
export const DJ_FILTER_HP_MIN_HZ = 20;
export const DJ_FILTER_HP_MAX_HZ = 8000;
export const DJ_FILTER_Q = Math.SQRT1_2;

export type DjFilterKind = 'bypass' | 'lowpass' | 'highpass';

export interface DjFilterSetting {
  kind: DjFilterKind;
  /** Grenzfrequenz in Hz (0 bei Bypass). */
  frequency: number;
}

/** Reglerwert (-1..1, nicht endlich → Mitte) → Filtertyp und Grenzfrequenz. */
export function djFilterSetting(value: number): DjFilterSetting {
  const v = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
  const a = Math.abs(v);
  if (a <= DJ_FILTER_DEADZONE) return { kind: 'bypass', frequency: 0 };
  const t = (a - DJ_FILTER_DEADZONE) / (1 - DJ_FILTER_DEADZONE);
  if (v < 0) {
    return { kind: 'lowpass', frequency: DJ_FILTER_LP_MAX_HZ * Math.pow(DJ_FILTER_LP_MIN_HZ / DJ_FILTER_LP_MAX_HZ, t) };
  }
  return { kind: 'highpass', frequency: DJ_FILTER_HP_MIN_HZ * Math.pow(DJ_FILTER_HP_MAX_HZ / DJ_FILTER_HP_MIN_HZ, t) };
}

/** Normierte Biquad-Koeffizienten (a0 = 1). */
export interface BiquadCoefficients {
  b0: number; b1: number; b2: number; a1: number; a2: number;
}

export function createBiquadCoefficients(): BiquadCoefficients {
  return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
}

/**
 * RBJ-Tief-/Hochpass in `out` schreiben. Frequenz wird unter Nyquist geklemmt
 * (0,45·fs), damit 44,1–192 kHz stabil bleiben. Bypass → Identität.
 */
export function djFilterCoefficients(
  kind: DjFilterKind,
  frequency: number,
  sampleRate: number,
  out: BiquadCoefficients,
): BiquadCoefficients {
  if (kind === 'bypass' || !(sampleRate > 0)) {
    out.b0 = 1; out.b1 = 0; out.b2 = 0; out.a1 = 0; out.a2 = 0;
    return out;
  }
  const f = Math.max(10, Math.min(frequency, sampleRate * 0.45));
  const w0 = (2 * Math.PI * f) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * DJ_FILTER_Q);
  const a0 = 1 + alpha;
  if (kind === 'lowpass') {
    out.b0 = (1 - cos) / 2 / a0;
    out.b1 = (1 - cos) / a0;
    out.b2 = out.b0;
  } else {
    out.b0 = (1 + cos) / 2 / a0;
    out.b1 = -(1 + cos) / a0;
    out.b2 = out.b0;
  }
  out.a1 = (-2 * cos) / a0;
  out.a2 = (1 - alpha) / a0;
  return out;
}
