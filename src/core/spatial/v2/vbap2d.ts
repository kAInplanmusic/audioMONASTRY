/**
 * spatialMONK · exakter 2D-VBAP (SP-P1-02) für echte Satellitenpositionen.
 *
 * Eine Rechnung für Monitor-Bus (`V2PreStereoSpatialBus`), Offline-Referenz
 * (`objectRenderer`) und Bewertung (`panQuality`):
 *  - Richtung je Lautsprecher und Quelle relativ zur Hörerposition,
 *  - Paarwahl über den Azimut (Wrap über 360°),
 *  - Gains per Inversion der 2×2-Lautsprechermatrix (Pulkki 1997),
 *  - Energienormierung g1² + g2² = 1.
 * Grenzfälle ohne NaN: Quelle exakt auf einem Lautsprecher → genau dieser
 * Kanal; kollineare Paare (gleicher Azimut) werden übersprungen; Lücken
 * ≥ 180° (Matrix nicht sinnvoll invertierbar) → Equal-Power-Interpolation
 * innerhalb dieses Paars (stetig, energieerhaltend); Quelle exakt am Hörplatz
 * → 0° (vorne), wie die Equal-Power-Interpolation.
 *
 * Die Matrix-Inversen werden beim Aufbau (Planwechsel, Nachricht vom
 * Haupt-Thread) vorberechnet; `panInto` allokiert nicht und ist für den
 * Audio-Thread geeignet.
 */
import type { SpatialSpeakerV2, SpatialVec2 } from './model';

export interface VbapGain2D { speakerId: string; gain: number }
/** Ergebnis eines Paar-Panners (gleiche Form wie `adjacentPan2DInto`). */
export interface PanPairOut { first: number; second: number; gainFirst: number; gainSecond: number }

const TAU = Math.PI * 2;
const EPS = 1e-9;
/** Restgain unter −240 dB (Gleitkommarest von sin/cos) wird exakt 0. */
const LEAK = 1e-12;

const angleOf = (x: number, y: number): number => {
  const v = Math.atan2(x, y);
  return v < 0 ? v + TAU : v;
};

/**
 * Vorberechnete VBAP-Tabelle für einen Ring. `points` in Eingabereihenfolge;
 * `first`/`second` im Ergebnis sind Indizes in `points`. Punkte am Hörplatz
 * (Abstand ≤ 1e-9) haben keine Richtung und werden ausgelassen.
 */
export class Vbap2dTable {
  readonly listenerX: number;
  readonly listenerY: number;
  /** Anzahl Lautsprecher mit Richtung. */
  readonly size: number;
  /** Sortiert nach Azimut: Eingabeindex, Winkel (rad), Lücke zum Nachfolger (rad). */
  private readonly index: Int32Array;
  private readonly angle: Float64Array;
  private readonly gap: Float64Array;
  /** Inverse je Paar (i, i+1): g1 = vx·m11 + vy·m21, g2 = vx·m12 + vy·m22. */
  private readonly m11: Float64Array;
  private readonly m12: Float64Array;
  private readonly m21: Float64Array;
  private readonly m22: Float64Array;
  /** 1 = Matrix gültig, 0 = Lücke ≥ 180° oder singulär → Equal-Power im Paar. */
  private readonly invertible: Uint8Array;

  constructor(listener: SpatialVec2, points: readonly (SpatialVec2 | null)[]) {
    if (!Number.isFinite(listener?.x) || !Number.isFinite(listener?.y)) throw new Error('Invalid spatial point');
    this.listenerX = listener.x;
    this.listenerY = listener.y;
    const list: { i: number; a: number; x: number; y: number }[] = [];
    points.forEach((p, i) => {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
      const dx = p.x - listener.x, dy = p.y - listener.y;
      const d = Math.hypot(dx, dy);
      if (d <= EPS) return;
      list.push({ i, a: angleOf(dx, dy), x: dx / d, y: dy / d });
    });
    list.sort((a, b) => a.a - b.a || a.i - b.i);
    const n = list.length;
    this.size = n;
    this.index = new Int32Array(n);
    this.angle = new Float64Array(n);
    this.gap = new Float64Array(n);
    this.m11 = new Float64Array(n); this.m12 = new Float64Array(n);
    this.m21 = new Float64Array(n); this.m22 = new Float64Array(n);
    this.invertible = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      const a = list[k], b = list[(k + 1) % n];
      this.index[k] = a.i;
      this.angle[k] = a.a;
      this.gap[k] = n === 1 ? TAU : (b.a - a.a + TAU) % TAU;
      const det = a.x * b.y - a.y * b.x;
      if (n > 1 && this.gap[k] > EPS && this.gap[k] < Math.PI - EPS && Math.abs(det) > EPS) {
        this.m11[k] = b.y / det; this.m12[k] = -a.y / det;
        this.m21[k] = -b.x / det; this.m22[k] = a.x / det;
        this.invertible[k] = 1;
      }
    }
  }

  /**
   * Paar und energienormierte Gains für die Quellposition (x, y) in Metern.
   * Keine Allokation. Ohne Lautsprecher: first = second = −1, Gains 0.
   */
  panInto(x: number, y: number, out: PanPairOut): void {
    const n = this.size;
    if (n === 0) { out.first = -1; out.second = -1; out.gainFirst = 0; out.gainSecond = 0; return; }
    let sx = x - this.listenerX, sy = y - this.listenerY;
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) { sx = 0; sy = 0; }
    const d = Math.hypot(sx, sy);
    // Quelle am Hörplatz: deterministisch vorne (0°), wie adjacentPan2DInto.
    const az = d <= EPS ? 0 : angleOf(sx, sy);
    const vx = d <= EPS ? 0 : sx / d, vy = d <= EPS ? 1 : sy / d;
    if (n === 1) { out.first = this.index[0]; out.second = this.index[0]; out.gainFirst = 1; out.gainSecond = 0; return; }
    for (let k = 0; k < n; k++) {
      const width = this.gap[k];
      if (width <= EPS) continue; // kollinear (gleicher Azimut): nächstes Paar
      const delta = (az - this.angle[k] + TAU) % TAU;
      if (delta > width + EPS) continue;
      const j = (k + 1) % n;
      out.first = this.index[k];
      out.second = this.index[j];
      let g1: number, g2: number;
      if (this.invertible[k] === 1) {
        g1 = vx * this.m11[k] + vy * this.m21[k];
        g2 = vx * this.m12[k] + vy * this.m22[k];
        if (!(g1 > 0)) g1 = 0;
        if (!(g2 > 0)) g2 = 0;
        const norm = Math.sqrt(g1 * g1 + g2 * g2);
        if (norm > EPS) { g1 /= norm; g2 /= norm; } else { g1 = 1; g2 = 0; }
      } else {
        const t = Math.max(0, Math.min(1, delta / width));
        g1 = Math.cos(t * Math.PI / 2); g2 = Math.sin(t * Math.PI / 2);
      }
      if (g1 < LEAK) { g1 = 0; g2 = 1; } else if (g2 < LEAK) { g1 = 1; g2 = 0; }
      out.gainFirst = g1;
      out.gainSecond = g2;
      return;
    }
    // Nur kollineare Paare (alle Lautsprecher auf einem Azimut): erster Kanal.
    out.first = this.index[0]; out.second = this.index[0]; out.gainFirst = 1; out.gainSecond = 0;
  }
}

/**
 * Gains je Lautsprecher (Eingabereihenfolge) für eine Punktquelle. Subwoofer
 * sind immer 0 (Bass separat über Bassmanagement). Nicht im Audio-Thread
 * aufrufen (baut die Tabelle neu auf); dort `Vbap2dTable.panInto` nutzen.
 */
export function calculateVbap2dGains(
  sourceM: SpatialVec2,
  listenerM: SpatialVec2,
  speakers: readonly SpatialSpeakerV2[],
): VbapGain2D[] {
  if (!Number.isFinite(sourceM?.x) || !Number.isFinite(sourceM?.y)) throw new Error('Invalid spatial point');
  const table = new Vbap2dTable(listenerM,
    speakers.map((s) => (s.role === 'satellite' ? s.positionM : null)));
  const gains = speakers.map((s) => ({ speakerId: s.id, gain: 0 }));
  const out: PanPairOut = { first: -1, second: -1, gainFirst: 0, gainSecond: 0 };
  table.panInto(sourceM.x, sourceM.y, out);
  if (out.first >= 0) gains[out.first].gain += out.gainFirst;
  if (out.second >= 0 && out.second !== out.first) gains[out.second].gain += out.gainSecond;
  return gains;
}

/** Basic dry-source gain application for OFFLINE tests only (not AudioWorklet). */
export function renderMonoVbap2dBlock(
  input: Float32Array,
  gains: readonly VbapGain2D[],
): Float32Array[] {
  return gains.map(({ gain }) => {
    const output = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const sample = Number.isFinite(input[i]) ? input[i] : 0;
      output[i] = sample * gain;
    }
    return output;
  });
}
