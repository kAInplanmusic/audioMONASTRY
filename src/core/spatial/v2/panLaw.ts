import { adjacentPan2DInto, type ClubPlan } from './clubPlanner';
import { Vbap2dTable, type PanPairOut } from './vbap2d';

/**
 * spatialMONK · wählbares Panning-Gesetz (TODO 5.6 SP-P1-02, 5.1 Bewertung).
 *
 *  - `equal-power`: Equal-Power-Interpolation über den Azimut zwischen den
 *    beiden Nachbarn (`adjacentPan2DInto`, bisheriges Verfahren).
 *  - `vbap2d`: exakter 2D-VBAP über die korrigierten Positionen (`vbap2d.ts`).
 * Beide liefern dasselbe Paar (Busskanal-Indizes in Azimut-Reihenfolge) und
 * g1² + g2² = 1; sie unterscheiden sich nur in der Aufteilung innerhalb des Paars.
 * Der Default steht in `DEFAULT_SPATIAL_PAN_LAW`; Begründung: SSOT.md,
 * spatialMONK, „Panning-Qualität“.
 */
export type SpatialPanLaw = 'equal-power' | 'vbap2d';
export const SPATIAL_PAN_LAWS: readonly SpatialPanLaw[] = ['equal-power', 'vbap2d'];
export const DEFAULT_SPATIAL_PAN_LAW: SpatialPanLaw = 'equal-power';

export function normalizePanLaw(v: unknown): SpatialPanLaw {
  return SPATIAL_PAN_LAWS.includes(v as SpatialPanLaw) ? v as SpatialPanLaw : DEFAULT_SPATIAL_PAN_LAW;
}

/** VBAP-Tabelle für die Satelliten eines Plans (Indizes = Plan-Reihenfolge). Nicht im Render bauen. */
export function vbapTableForPlan(plan: ClubPlan): Vbap2dTable {
  return new Vbap2dTable(plan.listenerM, plan.satellites.map((s) => s.positionM));
}

/**
 * Panner eines Plans: Tabelle einmal beim Planwechsel, `panInto` ohne
 * Allokation (Audio-Thread). `first`/`second` = Satellitenindex im Plan.
 */
export class PlanPanner {
  readonly law: SpatialPanLaw;
  private readonly plan: ClubPlan;
  private readonly table: Vbap2dTable | null;
  constructor(plan: ClubPlan, law: SpatialPanLaw = plan.panLaw ?? DEFAULT_SPATIAL_PAN_LAW) {
    this.plan = plan;
    this.law = normalizePanLaw(law);
    this.table = this.law === 'vbap2d' ? vbapTableForPlan(plan) : null;
  }
  panInto(x: number, y: number, out: PanPairOut): void {
    if (this.table) {
      this.table.panInto(x, y, out);
      if (out.first < 0) { out.first = 0; out.second = 0; out.gainFirst = 0; out.gainSecond = 0; }
      return;
    }
    adjacentPan2DInto(this.plan, x, y, out);
  }
}
