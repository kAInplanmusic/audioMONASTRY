import type { ClubPlan } from './clubPlanner';
import { PlanPanner, type SpatialPanLaw } from './panLaw';
import type { SpatialVec2 } from './model';

/**
 * spatialMONK · Panning-Qualität per Simulation (TODO 5.1 „Panning-Qualität
 * bewerten“). Rein rechnerisch, kein Audio, nicht im Render verwenden.
 *
 * Modell (Freifeld, frequenzunabhängig, ohne Präzedenzeffekt/Laufzeit):
 *  - Energie je Lautsprecher am Hörplatz e_i = g_i² / r_i² (1/r-Gesetz),
 *  - Energievektor rE = Σ e_i·u_i / Σ e_i (Gerzon), u_i = Richtung Hörplatz→LS,
 *  - Lokalisationsfehler = Winkel zwischen rE und der Richtung Hörplatz→Soll-
 *    position der Quelle (Quelle auf dem Lautsprecherrand im Sweep-Azimut,
 *    vom Zentrum aus gesehen),
 *  - Pegelschwankung = max − min der Summenenergie (dB) über den 360°-Sweep.
 * Geschätzt, nicht gemessen; ein Präzedenzeffekt würde außermittige Plätze
 * für alle Verfahren zusätzlich zum nächsten Lautsprecher ziehen.
 */

interface PanQualityAtPosition {
  position: SpatialVec2;
  meanErrorDeg: number;
  maxErrorDeg: number;
  meanRe: number;
  levelSpreadDb: number;
}
export interface PanQualityResult {
  law: SpatialPanLaw;
  positions: PanQualityAtPosition[];
  /** Mittel über alle außermittigen Hörplätze. */
  offCenterMeanErrorDeg: number;
  offCenterMaxErrorDeg: number;
  offCenterMeanRe: number;
  offCenterMaxLevelSpreadDb: number;
  /** Zentrum (Plan-Hörplatz). */
  center: PanQualityAtPosition;
}

/** Punkt auf dem Rechteck der Lautsprecher (Hülle) im Azimut `az` vom Plan-Hörplatz aus. */
function boundaryPoint(plan: ClubPlan, az: number): SpatialVec2 {
  const hw = plan.room.widthM / 2, hd = plan.room.depthM / 2;
  const l = plan.listenerM;
  const vx = Math.sin(az), vy = Math.cos(az);
  let t = Infinity;
  if (vx > 1e-12) t = Math.min(t, (hw - l.x) / vx);
  if (vx < -1e-12) t = Math.min(t, (-hw - l.x) / vx);
  if (vy > 1e-12) t = Math.min(t, (hd - l.y) / vy);
  if (vy < -1e-12) t = Math.min(t, (-hd - l.y) / vy);
  return { x: l.x + vx * t, y: l.y + vy * t };
}

const wrapDeg = (d: number) => Math.abs(((d + 540) % 360) - 180);

/** Gains je Satellit (Plan-Reihenfolge) für eine Quellposition. */
function lawGainsInto(panner: PlanPanner, x: number, y: number, out: Float64Array): void {
  if (panner.spread) { panner.gainsInto(x, y, out); return; }
  out.fill(0);
  const p = { first: 0, second: 0, gainFirst: 0, gainSecond: 0 };
  panner.panInto(x, y, p);
  out[p.first] += p.gainFirst;
  if (p.second !== p.first) out[p.second] += p.gainSecond;
}

export function evaluatePanLaw(plan: ClubPlan, law: SpatialPanLaw, positions: readonly SpatialVec2[],
  stepDeg = 1): PanQualityResult {
  const sats = plan.satellites;
  const panner = new PlanPanner(plan, law);
  const g = new Float64Array(sats.length);
  const all = [plan.listenerM, ...positions];
  const rows = all.map((pos): PanQualityAtPosition => {
    let errSum = 0, errMax = 0, reSum = 0, lvMin = Infinity, lvMax = -Infinity, count = 0;
    for (let deg = 0; deg < 360; deg += stepDeg) {
      const az = deg * Math.PI / 180;
      const src = boundaryPoint(plan, az);
      lawGainsInto(panner, src.x, src.y, g);
      let ex = 0, ey = 0, e = 0;
      for (let i = 0; i < sats.length; i++) {
        if (g[i] === 0) continue;
        const dx = sats[i].positionM.x - pos.x, dy = sats[i].positionM.y - pos.y;
        const r2 = Math.max(1e-4, dx * dx + dy * dy), r = Math.sqrt(r2);
        const ei = g[i] * g[i] / r2;
        ex += ei * dx / r; ey += ei * dy / r; e += ei;
      }
      if (!(e > 0)) continue;
      const perceived = Math.atan2(ex, ey) * 180 / Math.PI;
      const intended = Math.atan2(src.x - pos.x, src.y - pos.y) * 180 / Math.PI;
      const err = wrapDeg(perceived - intended);
      errSum += err; errMax = Math.max(errMax, err);
      reSum += Math.hypot(ex, ey) / e;
      const db = 10 * Math.log10(e);
      lvMin = Math.min(lvMin, db); lvMax = Math.max(lvMax, db);
      count++;
    }
    return { position: { ...pos }, meanErrorDeg: errSum / count, maxErrorDeg: errMax,
      meanRe: reSum / count, levelSpreadDb: lvMax - lvMin };
  });
  const off = rows.slice(1);
  const mean = (f: (r: PanQualityAtPosition) => number) => off.reduce((s, r) => s + f(r), 0) / off.length;
  return {
    law, positions: rows, center: rows[0],
    offCenterMeanErrorDeg: mean((r) => r.meanErrorDeg),
    offCenterMaxErrorDeg: Math.max(...off.map((r) => r.maxErrorDeg)),
    offCenterMeanRe: mean((r) => r.meanRe),
    offCenterMaxLevelSpreadDb: Math.max(...off.map((r) => r.levelSpreadDb)),
  };
}

/** Raster außermittiger Publikumsplätze: 3×3 auf ±`fraction`·halbe Raumgröße ohne Zentrum. */
export function audienceGrid(plan: ClubPlan, fraction = 0.5): SpatialVec2[] {
  const out: SpatialVec2[] = [];
  for (const fx of [-1, 0, 1]) for (const fy of [-1, 0, 1]) {
    if (fx === 0 && fy === 0) continue;
    out.push({ x: fx * fraction * plan.room.widthM / 2, y: fy * fraction * plan.room.depthM / 2 });
  }
  return out;
}
