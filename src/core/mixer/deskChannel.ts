/**
 * audioMONASTRY · mixerMONK-Kanalzug als reine Funktion (TODO 2.1)
 * =================================================================
 * Eine Rechnung für beide Abnehmer des Pult-Stands (`desk` in den Session-Settings):
 * den lokalen Monitor (`MixerDesk.pushChannel` → audioEngine/V2-Graph) und den
 * Backend-Main (`server/backendMainProcessorControl.ts` → `backendMainProcessors.ts`).
 * Ohne Importe, damit Server und Client dieselbe Datei nutzen.
 */

export type DeskXf = 'A' | 'T' | 'B';

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const num = (v: unknown, fallback: number): number => typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Crossfader-Anteil je Seite: weich = gleiche Leistung, hart = Schnitt; THRU = 1. */
export function deskXfGain(side: unknown, xfd: unknown, curve: unknown): number {
  if (side !== 'A' && side !== 'B') return 1;
  const x = clamp(num(xfd, 0.5), 0, 1);
  const v = side === 'A' ? 1 - x : x;
  return curve === 'cut' ? (v > 0.02 ? 1 : 0) : Math.sin((v * Math.PI) / 2);
}

/**
 * Wirksamer linearer Kanal-Gain (0..1,5): Fader · Trim · Crossfader, Mute/Solo.
 * `stopped` (Deck gestoppt) gilt nur lokal; der Backend-Main bekommt dann ohnehin kein Signal.
 */
export function deskChannelGain(desk: unknown, index: number, stopped = false): number {
  const d = rec(desk);
  const channels = Array.isArray(d.channels) ? d.channels.map(rec) : [];
  const c = channels[index] ?? {};
  const soloOn = channels.some(x => x.solo === true);
  if (c.mute === true || stopped || (soloOn && c.solo !== true)) return 0;
  return Math.min(1.5, Math.max(0, num(c.fader, 0.75)) * Math.pow(10, num(c.trim, 0) / 20) * deskXfGain(c.xf, d.xfd, d.curve));
}

/**
 * TODO 3.5 (c): Master-Fader des Pults („Main-Out LEVEL", `desk.master`) = Main-Pegel wie am
 * Pioneer DJM, also Teil von Main/PA und nicht nur Abhörregler. Linear 0..1,5; fehlt → 1.
 * Backend-Main und Monitor multiplizieren ihn mit dem masterMONK-Gain in derselben Stufe
 * (nach dem 12-Band-EQ, vor dem Limiter, 5-ms-Rampe: `mainOutputGain`).
 */
export const DESK_MASTER_MAX = 1.5;
export function deskMasterLevel(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, 0, DESK_MASTER_MAX) : 1;
}

/** Werte eines Kanalzugs, wie Monitor und Backend-Main sie erhalten. */
export interface DeskChannelValues {
  gain: number;
  pan: number;
  filter: number;
  /** Pult-Send 0..1 (post-fader); Makro 2 skaliert ihn an beiden Enden. */
  send: number;
  /** Nur Monitor (PFL/Kopfhörer); nie im Main. */
  cue: boolean;
  /** DJ-Kanal-EQ Hi/Mid/Low in dB (−26…+6, 0 = Bypass); wirkt vor dem Kanalfilter, an beiden Enden `DeskChannelEq`. */
  hi: number; mid: number; low: number;
}

export function deskChannelValues(desk: unknown, index: number, stopped = false): DeskChannelValues {
  const d = rec(desk);
  const c = rec(Array.isArray(d.channels) ? d.channels[index] : undefined);
  return {
    gain: deskChannelGain(desk, index, stopped),
    pan: clamp(num(c.pan, 0), -1, 1),
    filter: clamp(num(c.filter, 0), -1, 1),
    send: clamp(num(c.send, 0), 0, 1),
    cue: c.cue === true,
    hi: deskEqDb(c.hi), mid: deskEqDb(c.mid), low: deskEqDb(c.low),
  };
}

/* ------------------------------------------------------------------ */
/* DJ-Kanal-EQ Hi/Mid/Low (Betreiber 2026-12-15, AGENTS.md #7)          */
/* ------------------------------------------------------------------ */

/** Bereich je Band wie Pioneer DJM: −26 dB (Kill) bis +6 dB, Mitte 0 dB = bitgleicher Bypass. */
export const DESK_EQ_MIN_DB = -26;
export const DESK_EQ_MAX_DB = 6;
/** Low-Shelf, Mid-Glocke, High-Shelf (Frequenz in Hz). */
export const DESK_EQ_LOW_HZ = 70;
export const DESK_EQ_MID_HZ = 1000;
export const DESK_EQ_HIGH_HZ = 13000;
/** Güte der Mid-Glocke (breit wie am DJ-Pult). */
export const DESK_EQ_MID_Q = 0.7;
/** Shelf-Steilheit S (RBJ), 1 = steilste Form ohne Überschwinger. */
export const DESK_EQ_SHELF_S = 1;
/** Werte darunter (Betrag, dB) gelten als neutral. */
export const DESK_EQ_NEUTRAL_DB = 0.01;

export type DeskEqBand = 'low' | 'mid' | 'high';
export const DESK_EQ_BANDS: readonly DeskEqBand[] = ['low', 'mid', 'high'];

/** Sollwert eines Bandes klemmen; nicht endlich → neutral. */
export function deskEqDb(v: unknown): number {
  const g = clamp(num(v, 0), DESK_EQ_MIN_DB, DESK_EQ_MAX_DB);
  return Math.abs(g) < DESK_EQ_NEUTRAL_DB ? 0 : g;
}

/**
 * Koeffizienten (b0, b1, b2, a1, a2; a0 = 1) eines Bandes in `out` ab `offset`.
 * 0 dB → exakte Identität. Frequenz unter 0,45·fs geklemmt (44,1–192 kHz stabil).
 */
export function writeDeskEqBand(band: DeskEqBand, gainDb: number, sampleRate: number, out: { [i: number]: number }, offset = 0): void {
  if (gainDb === 0 || !(sampleRate > 0)) {
    out[offset] = 1; out[offset + 1] = 0; out[offset + 2] = 0; out[offset + 3] = 0; out[offset + 4] = 0;
    return;
  }
  const hz = band === 'low' ? DESK_EQ_LOW_HZ : band === 'mid' ? DESK_EQ_MID_HZ : DESK_EQ_HIGH_HZ;
  const f = Math.min(hz, sampleRate * 0.45);
  const w = (2 * Math.PI * f) / sampleRate;
  const cw = Math.cos(w), sn = Math.sin(w);
  const a = Math.pow(10, gainDb / 40);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (band === 'mid') {
    const alpha = sn / (2 * DESK_EQ_MID_Q);
    b0 = 1 + alpha * a; b1 = -2 * cw; b2 = 1 - alpha * a;
    a0 = 1 + alpha / a; a1 = -2 * cw; a2 = 1 - alpha / a;
  } else {
    const low = band === 'low';
    const alpha = (sn / 2) * Math.sqrt((a + 1 / a) * (1 / DESK_EQ_SHELF_S - 1) + 2);
    const twoSA = 2 * Math.sqrt(a) * alpha;
    const sign = low ? -1 : 1;
    b0 = a * ((a + 1) + sign * (a - 1) * cw + twoSA);
    b1 = low ? 2 * a * ((a - 1) - (a + 1) * cw) : -2 * a * ((a - 1) + (a + 1) * cw);
    b2 = a * ((a + 1) + sign * (a - 1) * cw - twoSA);
    a0 = (a + 1) - sign * (a - 1) * cw + twoSA;
    a1 = low ? -2 * ((a - 1) + (a + 1) * cw) : 2 * ((a - 1) - (a + 1) * cw);
    a2 = (a + 1) - sign * (a - 1) * cw - twoSA;
  }
  out[offset] = b0 / a0; out[offset + 1] = b1 / a0; out[offset + 2] = b2 / a0;
  out[offset + 3] = a1 / a0; out[offset + 4] = a2 / a0;
}

/** Stabilitätsprüfung (gleiche Bedingung wie `isStableBiquad` in `shared/eqMath.ts`). */
function stableAt(c: ArrayLike<number>, o: number): boolean {
  for (let i = 0; i < 5; i++) if (!Number.isFinite(c[o + i])) return false;
  const a1 = c[o + 3], a2 = c[o + 4];
  return Math.abs(a2) < 1 && Math.abs(a1) < 1 + a2;
}

/** Betrag in dB der Hi/Mid/Low-Kette bei `freq` (für Kurven und Tests). */
export function deskEqResponseDb(gains: { low: number; mid: number; high: number }, freq: number, sampleRate: number): number {
  const c = [0, 0, 0, 0, 0];
  const w = (2 * Math.PI * freq) / sampleRate;
  let db = 0;
  for (const band of DESK_EQ_BANDS) {
    writeDeskEqBand(band, deskEqDb(gains[band]), sampleRate, c);
    const cr1 = Math.cos(w), ci1 = -Math.sin(w), cr2 = Math.cos(2 * w), ci2 = -Math.sin(2 * w);
    const nr = c[0] + c[1] * cr1 + c[2] * cr2, ni = c[1] * ci1 + c[2] * ci2;
    const dr = 1 + c[3] * cr1 + c[4] * cr2, di = c[3] * ci1 + c[4] * ci2;
    db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  return db;
}

/** Koeffizienten alle CHUNK Samples aus den geglätteten dB-Werten neu (Glättung τ = 10 ms). */
const DESK_EQ_CHUNK = 32;
const DESK_EQ_TAU_SEC = 0.01;
/** Unterhalb dieses Abstands (dB) springt die Glättung auf den Sollwert. */
const DESK_EQ_SNAP_DB = 1e-3;
const DESK_EQ_MAX_CH = 8;

/**
 * Zustandsbehafteter Hi/Mid/Low-Kanal-EQ – EINE Implementierung für V2-Monitor
 * (`DeskChannelEqNode`) und Backend-Main (`backendMainProcessors.ts`).
 * - Alle Bänder 0 dB und ausgeglichen → Puffer bleibt unverändert (bitgleich).
 * - Sollwertänderung: dB je Band einpolig geglättet, Koeffizienten je 32 Samples
 *   neu; instabile Sätze werden verworfen (letzter stabiler bleibt).
 * - Keine Allokation in `process`, keine Latenz (IIR, Transposed Direct Form II).
 */
export class DeskChannelEq {
  /** Soll- und geglättete Ist-Werte [low, mid, high] in dB. */
  private readonly target = new Float64Array(3);
  private readonly current = new Float64Array(3);
  /** 3 Bänder × 5 Koeffizienten, plus Scratch. */
  private readonly coeffs = new Float64Array(15);
  private readonly scratch = new Float64Array(5);
  /** z1, z2 je Band und Kanal. */
  private readonly z = new Float64Array(DESK_EQ_MAX_CH * 3 * 2);
  private alpha = 0;
  private rate = 0;
  private active = false;
  /** Verworfene instabile Koeffizientensätze (Diagnose). */
  unstableRejected = 0;

  constructor(sampleRate = 48000) { this.setSampleRate(sampleRate); }

  setSampleRate(sampleRate: number): void {
    if (!(sampleRate > 0) || sampleRate === this.rate) return;
    this.rate = sampleRate;
    this.alpha = 1 - Math.exp(-DESK_EQ_CHUNK / (sampleRate * DESK_EQ_TAU_SEC));
    if (this.active) this.writeCoeffs();
  }

  /** Sollwerte in dB (geklemmt, nicht endlich → 0). */
  setGains(low: unknown, mid: unknown, high: unknown): void {
    this.target[0] = deskEqDb(low); this.target[1] = deskEqDb(mid); this.target[2] = deskEqDb(high);
  }

  getTargets(): { low: number; mid: number; high: number } {
    return { low: this.target[0], mid: this.target[1], high: this.target[2] };
  }

  /** true = Puffer wird nicht angefasst (alle Bänder neutral und ausgeglichen). */
  isBypassed(): boolean {
    return !this.active && this.target[0] === 0 && this.target[1] === 0 && this.target[2] === 0;
  }

  reset(): void {
    this.z.fill(0);
    for (let k = 0; k < 3; k++) this.current[k] = this.target[k];
    this.active = !(this.current[0] === 0 && this.current[1] === 0 && this.current[2] === 0);
    if (this.active) this.writeCoeffs();
  }

  private writeCoeffs(): void {
    for (let k = 0; k < 3; k++) {
      writeDeskEqBand(DESK_EQ_BANDS[k], this.current[k], this.rate, this.scratch);
      if (!stableAt(this.scratch, 0)) { this.unstableRejected++; continue; }
      for (let i = 0; i < 5; i++) this.coeffs[k * 5 + i] = this.scratch[i];
    }
  }

  /** Bearbeitet die ersten `channels` Puffer in-place (Länge n). */
  process(bufs: ArrayLike<Float32Array | Float64Array>, channels: number, n: number): void {
    const t = this.target, cur = this.current;
    if (!this.active) {
      if (t[0] === 0 && t[1] === 0 && t[2] === 0) return;
      // Aus dem Bypass: Zustand leer, Glättung startet bei 0 dB (Identität) → kein Klick.
      this.z.fill(0); this.active = true;
    }
    const chs = Math.min(channels, DESK_EQ_MAX_CH);
    const c = this.coeffs, z = this.z;
    for (let start = 0; start < n; start += DESK_EQ_CHUNK) {
      let moving = false;
      for (let k = 0; k < 3; k++) {
        const d = t[k] - cur[k];
        if (d === 0) continue;
        cur[k] = Math.abs(d) < DESK_EQ_SNAP_DB ? t[k] : cur[k] + d * this.alpha;
        moving = true;
        // Band erreicht 0 dB (Identität): sein Zustand ruht, bis es wieder wirkt.
        if (cur[k] === 0) for (let ch = 0; ch < DESK_EQ_MAX_CH; ch++) { z[(ch * 3 + k) * 2] = 0; z[(ch * 3 + k) * 2 + 1] = 0; }
      }
      if (moving || start === 0) this.writeCoeffs();
      const end = Math.min(n, start + DESK_EQ_CHUNK);
      for (let ch = 0; ch < chs; ch++) {
        const x = bufs[ch];
        for (let k = 0; k < 3; k++) {
          const o = k * 5;
          if (cur[k] === 0) continue; // Identität
          const b0 = c[o], b1 = c[o + 1], b2 = c[o + 2], a1 = c[o + 3], a2 = c[o + 4];
          const zi = (ch * 3 + k) * 2;
          let z1 = z[zi], z2 = z[zi + 1];
          for (let i = start; i < end; i++) {
            const xi = x[i];
            const y = b0 * xi + z1;
            z1 = b1 * xi - a1 * y + z2;
            z2 = b2 * xi - a2 * y;
            x[i] = y;
          }
          if (z1 > -1e-20 && z1 < 1e-20) z1 = 0;
          if (z2 > -1e-20 && z2 < 1e-20) z2 = 0;
          z[zi] = z1; z[zi + 1] = z2;
        }
      }
    }
    if (cur[0] === 0 && cur[1] === 0 && cur[2] === 0 && t[0] === 0 && t[1] === 0 && t[2] === 0) {
      this.active = false; this.z.fill(0);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Sechs Pad-Regler je Deck = Kanalzug des Deck-Kanals (2026-12-15)     */
/* ------------------------------------------------------------------ */

export type DeskPadField = 'trim' | 'hi' | 'mid' | 'low' | 'filter' | 'send';

export interface DeskPadKnob {
  field: DeskPadField;
  label: string;
  title: string;
  min: number;
  max: number;
  def: number;
  unit: 'db' | 'flt' | 'pct';
}

/**
 * Regler 1–6 der Pad-Decks: Trim, Hi, Mid, Low, Color/Filter, FX-Send.
 * Bereiche wie am Kanalzug (`MixerDesk`); geschrieben wird `desk.channels[ch]`
 * (nur Halter). Die Deck-Rate liegt ausschließlich am Tempo-Fader.
 */
export const DESK_PAD_KNOBS: readonly DeskPadKnob[] = [
  { field: 'trim', label: 'Trim', title: 'Trim (Eingangspegel) des Deck-Kanals', min: -12, max: 12, def: 0, unit: 'db' },
  { field: 'hi', label: 'Hi', title: 'EQ Höhen des Deck-Kanals (13 kHz, −26…+6 dB)', min: DESK_EQ_MIN_DB, max: DESK_EQ_MAX_DB, def: 0, unit: 'db' },
  { field: 'mid', label: 'Mid', title: 'EQ Mitten des Deck-Kanals (1 kHz, −26…+6 dB)', min: DESK_EQ_MIN_DB, max: DESK_EQ_MAX_DB, def: 0, unit: 'db' },
  { field: 'low', label: 'Low', title: 'EQ Bässe des Deck-Kanals (70 Hz, −26…+6 dB)', min: DESK_EQ_MIN_DB, max: DESK_EQ_MAX_DB, def: 0, unit: 'db' },
  { field: 'filter', label: 'Color', title: 'Color/Filter des Deck-Kanals: links Tiefpass, rechts Hochpass', min: -1, max: 1, def: 0, unit: 'flt' },
  { field: 'send', label: 'FX', title: 'FX-Send des Deck-Kanals (post-fader)', min: 0, max: 1, def: 0, unit: 'pct' },
];

/** Reglerwert eines Pad-Reglers geklemmt als Pult-Patch (nicht endlich → kein Patch). */
export function deskPadPatch(index: number, value: number): Partial<Record<DeskPadField, number>> | null {
  const k = DESK_PAD_KNOBS[index];
  if (!k || !Number.isFinite(value)) return null;
  return { [k.field]: clamp(value, k.min, k.max) };
}
