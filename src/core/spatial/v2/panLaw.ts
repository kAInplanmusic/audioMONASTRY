import { adjacentPan2DInto, type ClubPlan } from './clubPlanner';
import { Vbap2dTable, type PanPairOut } from './vbap2d';

/**
 * spatialMONK · wählbares Panning-Gesetz (SP-P1-02, SP-P2-02).
 *
 * Paar-Verfahren (höchstens zwei Lautsprecher je Quelle):
 *  - `equal-power`: Equal-Power-Interpolation über den Azimut zwischen den
 *    beiden Nachbarn (`adjacentPan2DInto`).
 *  - `vbap2d`: exakter 2D-VBAP über die korrigierten Positionen (`vbap2d.ts`).
 * Flächen-Verfahren (alle Lautsprecher tragen bei):
 *  - `dbap`: Abstand Quelle–Lautsprecher (Lossius 2009), braucht keinen Hörplatz.
 *  - `hoa2d`: horizontales Ambisonics 3. Ordnung, max-rE, über den Azimut.
 * Alle liefern Σg² = 1. Der Default steht in `DEFAULT_SPATIAL_PAN_LAW`;
 * Vergleich und Begründung: SSOT.md, spatialMONK, „Panning-Qualität“.
 */
export type SpatialPanLaw = 'equal-power' | 'vbap2d' | 'dbap' | 'hoa2d';
export const SPATIAL_PAN_LAWS: readonly SpatialPanLaw[] = ['equal-power', 'vbap2d', 'dbap', 'hoa2d'];
export const DEFAULT_SPATIAL_PAN_LAW: SpatialPanLaw = 'equal-power';

export function normalizePanLaw(v: unknown): SpatialPanLaw {
  return SPATIAL_PAN_LAWS.includes(v as SpatialPanLaw) ? v as SpatialPanLaw : DEFAULT_SPATIAL_PAN_LAW;
}

/** DBAP: Unschärfe, damit eine Quelle auf dem Lautsprecher endlich bleibt. */
const DBAP_BLUR_M = 0.2;
const HOA_ORDER = 3;
/** max-rE-Gewichte (2D) der Ordnungen 1..3: cos(mπ/(2N+2)), Faktor 2 aus der Reihe. */
const HOA_W1 = 2 * Math.cos(Math.PI / (2 * HOA_ORDER + 2));
const HOA_W2 = 2 * Math.cos(2 * Math.PI / (2 * HOA_ORDER + 2));
const HOA_W3 = 2 * Math.cos(3 * Math.PI / (2 * HOA_ORDER + 2));

/** VBAP-Tabelle für die Satelliten eines Plans (Indizes = Plan-Reihenfolge). Nicht im Render bauen. */
function vbapTableForPlan(plan: ClubPlan): Vbap2dTable {
  return new Vbap2dTable(plan.listenerM, plan.satellites.map((s) => s.positionM));
}

/**
 * Panner eines Plans: Tabellen einmal beim Planwechsel, danach ohne
 * Allokation (Audio-Thread). Indizes = Satellitenindex im Plan.
 */
export class PlanPanner {
  readonly law: SpatialPanLaw;
  /** Alle Lautsprecher tragen bei: `gainsInto` statt `panInto`. */
  readonly spread: boolean;
  private readonly plan: ClubPlan;
  private readonly table: Vbap2dTable | null;
  /** x/y je Satellit: Position (DBAP) bzw. Einheitsrichtung vom Hörplatz (HOA). */
  private readonly px: Float64Array;
  private readonly py: Float64Array;
  /** HOA: Winkelanteil je Satellit, damit dicht stehende Lautsprecher nicht mehrfach zählen. */
  private readonly share: Float64Array;
  constructor(plan: ClubPlan, law: SpatialPanLaw = plan.panLaw ?? DEFAULT_SPATIAL_PAN_LAW) {
    this.plan = plan;
    this.law = normalizePanLaw(law);
    this.spread = this.law === 'dbap' || this.law === 'hoa2d';
    this.table = this.law === 'vbap2d' ? vbapTableForPlan(plan) : null;
    const n = plan.satellites.length, gaps = plan.angularGapsDeg;
    this.px = new Float64Array(n); this.py = new Float64Array(n); this.share = new Float64Array(n);
    plan.satellites.forEach((s, i) => {
      if (this.law === 'dbap') { this.px[i] = s.positionM.x; this.py[i] = s.positionM.y; return; }
      const a = s.azimuthDeg * Math.PI / 180;
      this.px[i] = Math.sin(a); this.py[i] = Math.cos(a);
      this.share[i] = (gaps[i] + gaps[(i + n - 1) % n]) / 720;
    });
  }
  /** Nur Paar-Verfahren. */
  panInto(x: number, y: number, out: PanPairOut): void {
    if (this.table) {
      this.table.panInto(x, y, out);
      if (out.first < 0) { out.first = 0; out.second = 0; out.gainFirst = 0; out.gainSecond = 0; }
      return;
    }
    adjacentPan2DInto(this.plan, x, y, out);
  }
  /** Nur Flächen-Verfahren: Gewicht je Satellit (Plan-Reihenfolge), Σg² = 1. */
  gainsInto(x: number, y: number, out: Float64Array): void {
    const n = this.px.length;
    let sum = 0;
    if (this.law === 'dbap') {
      for (let i = 0; i < n; i++) {
        const dx = this.px[i] - x, dy = this.py[i] - y;
        const g = 1 / Math.sqrt(dx * dx + dy * dy + DBAP_BLUR_M * DBAP_BLUR_M);
        out[i] = g; sum += g * g;
      }
    } else {
      let ux = x - this.plan.listenerM.x, uy = y - this.plan.listenerM.y;
      const d = Math.sqrt(ux * ux + uy * uy);
      // Quelle am Hörplatz: keine Richtung, gleichmäßig aus allen Lautsprechern.
      if (d < 1e-6) { ux = 0; uy = 0; } else { ux /= d; uy /= d; }
      for (let i = 0; i < n; i++) {
        const c = ux * this.px[i] + uy * this.py[i];
        const near = d < 1e-6 ? 1 : 1 + HOA_W1 * c + HOA_W2 * (2 * c * c - 1) + HOA_W3 * (4 * c * c * c - 3 * c);
        const g = near * this.share[i];
        out[i] = g; sum += g * g;
      }
    }
    const k = sum > 0 ? 1 / Math.sqrt(sum) : 0;
    for (let i = 0; i < n; i++) out[i] *= k;
  }
}
