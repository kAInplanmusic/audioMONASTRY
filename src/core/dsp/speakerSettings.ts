/**
 * dspMONK · Lautsprecher-Ausgang: Einstellungen (Betreiber 2026-12-29)
 * ====================================================================
 * Session-Abschnitt `dsp.output`. Er wirkt nur am PA-Gerät (`/master-out`), nie im Main oder im
 * Abhören der Nutzer. Ohne gespeicherten Stand spielt das Gerät unverändert Stereo.
 */
import { filterSpecs, rangeValue, type Range } from './masterSuiteSettings';
import type { FilterSpec } from './filterBank';
import { isCrossoverType, type CrossoverType } from './crossover';

export const SPEAKER_MAX_CHANNELS = 8;
export const SPEAKER_MAX_PEQ = 5;
export const SPEAKER_MAX_FIRS = 8;
export const SPEAKER_CHANNEL_RANGES = {
  l: [-1, 1, 0], r: [-1, 1, 0], hpHz: [10, 20000, 100], lpHz: [10, 20000, 100], delay: [0, 200, 0], gain: [-60, 12, 0], limit: [-40, 0, 0],
} as const satisfies Record<string, Range>;
export const SPEAKER_RANGES = { volume: [-60, 0, 0] } as const satisfies Record<string, Range>;
/** Loudness: volle Anhebung 20 dB unter der Referenzlautstärke, darüber keine. */
export const LOUDNESS_RANGES = { ref: [-40, 0, 0], bass: [0, 12, 8], treble: [0, 12, 4] } as const satisfies Record<string, Range>;
export const LOUDNESS_SPAN_DB = 20;
/** Limiter-Schwelle 0 dB = Kanal-Limiter aus. */
export const SPEAKER_LIMIT_OFF_DB = 0;

export interface FirRef { id: string; ch: 0 | 1 }
/** Hochgeladener FIR-Filter; die Koeffizienten liegen unter `speakerFirKey(id)` im Studio-Speicher. */
export interface FirInfo { id: string; name: string; rate: number; taps: number; channels: 1 | 2 }
export interface SpeakerChannel {
  name: string; l: number; r: number; hp: CrossoverType; hpHz: number; lp: CrossoverType; lpHz: number;
  delay: number; gain: number; limit: number; invert: boolean; mute: boolean; peq: FilterSpec[]; fir: FirRef | null;
}
export interface SpeakerSettings {
  on: boolean; volume: number; linear: boolean;
  loudness: { on: boolean; ref: number; bass: number; treble: number };
  /** Raumkorrektur auf dem Stereosignal vor der Matrix. */
  room: string | null;
  firs: FirInfo[];
  out: SpeakerChannel[];
}

type Raw = Record<string, unknown>;
const rec = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : {});
const FIR_ID = /^[a-z0-9]{6,24}$/;
const firId = (v: unknown): string | null => (typeof v === 'string' && FIR_ID.test(v) ? v : null);
export const speakerFirKey = (id: string): string => `dsp_fir_${id}`;

function channel(raw: unknown, index: number): SpeakerChannel {
  const r = rec(raw), fir = rec(r.fir), id = firId(fir.id);
  const num = Object.fromEntries(Object.entries(SPEAKER_CHANNEL_RANGES).map(([k, range]) => [k, rangeValue(r[k], range)])) as Record<keyof typeof SPEAKER_CHANNEL_RANGES, number>;
  return {
    ...num, name: typeof r.name === 'string' && r.name ? r.name.slice(0, 24) : `Ausgang ${index + 1}`,
    hp: isCrossoverType(r.hp) ? r.hp : 'off', lp: isCrossoverType(r.lp) ? r.lp : 'off',
    invert: r.invert === true, mute: r.mute === true, peq: filterSpecs(r.peq, SPEAKER_MAX_PEQ), fir: id ? { id, ch: fir.ch === 1 ? 1 : 0 } : null,
  };
}

export function speakerSettings(raw: unknown): SpeakerSettings {
  const r = rec(raw), loud = rec(r.loudness);
  const firs = (Array.isArray(r.firs) ? r.firs.slice(0, SPEAKER_MAX_FIRS) : []).flatMap((entry): FirInfo[] => {
    const f = rec(entry), id = firId(f.id);
    return id ? [{ id, name: String(f.name ?? id).slice(0, 60), rate: rangeValue(f.rate, [8000, 384000, 48000]), taps: rangeValue(f.taps, [1, 1 << 17, 1]), channels: f.channels === 2 ? 2 : 1 }] : [];
  });
  return {
    on: r.on === true, volume: rangeValue(r.volume, SPEAKER_RANGES.volume), linear: r.linear === true,
    loudness: { on: loud.on === true, ref: rangeValue(loud.ref, LOUDNESS_RANGES.ref), bass: rangeValue(loud.bass, LOUDNESS_RANGES.bass), treble: rangeValue(loud.treble, LOUDNESS_RANGES.treble) },
    room: firId(r.room), firs,
    out: (Array.isArray(r.out) && r.out.length ? r.out : SPEAKER_LAYOUTS.stereo.out).slice(0, SPEAKER_MAX_CHANNELS).map(channel),
  };
}

/** Benutzte FIR-Dateien. */
export function speakerFirIds(s: SpeakerSettings): string[] {
  return s.on ? [...new Set([s.room, ...s.out.map((c) => c.fir?.id)].filter((id): id is string => Boolean(id)))] : [];
}

/** Loudness-Anhebung (dB) für die eingestellte Ausgangslautstärke. */
export function loudnessGains(s: SpeakerSettings): { bass: number; treble: number } {
  const amount = s.loudness.on ? Math.max(0, Math.min(1, (s.loudness.ref - s.volume) / LOUDNESS_SPAN_DB)) : 0;
  return { bass: s.loudness.bass * amount, treble: s.loudness.treble * amount };
}

const L = { l: 1, r: 0 }, R = { l: 0, r: 1 }, SUM = { l: 0.5, r: 0.5 };
const way = (name: string, side: { l: number; r: number }, low?: number, high?: number) => ({
  name, ...side, ...(low ? { hp: 'lr24', hpHz: low } : {}), ...(high ? { lp: 'lr24', lpHz: high } : {}),
});
/** Startpunkte für gängige Aufbauten; alles bleibt frei änderbar. */
export const SPEAKER_LAYOUTS: Readonly<Record<string, { label: string; out: object[] }>> = {
  stereo: { label: 'Stereo (2)', out: [way('Links', L), way('Rechts', R)] },
  sub: { label: 'Stereo + Sub (3)', out: [way('Links', L, 90), way('Rechts', R, 90), way('Sub', SUM, 0, 90)] },
  way2: { label: '2-Wege aktiv (4)', out: [way('Links Tief', L, 0, 2000), way('Links Hoch', L, 2000), way('Rechts Tief', R, 0, 2000), way('Rechts Hoch', R, 2000)] },
  way3: { label: '3-Wege aktiv (6)', out: [way('Links Bass', L, 0, 300), way('Links Mitte', L, 300, 3000), way('Links Hoch', L, 3000), way('Rechts Bass', R, 0, 300), way('Rechts Mitte', R, 300, 3000), way('Rechts Hoch', R, 3000)] },
  way3sub: { label: '3-Wege + 2 Subs (8)', out: [way('Links Bass', L, 90, 300), way('Links Mitte', L, 300, 3000), way('Links Hoch', L, 3000), way('Rechts Bass', R, 90, 300), way('Rechts Mitte', R, 300, 3000), way('Rechts Hoch', R, 3000), way('Sub 1', SUM, 0, 90), way('Sub 2', SUM, 0, 90)] },
};
