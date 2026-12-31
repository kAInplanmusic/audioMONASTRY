/** Stand der gemieteten KI-Karten, wie ihn die App anzeigt (`GET /api/ai/fleet/power`). */
export type FleetPowerPhase = 'unknown' | 'off' | 'requested' | 'starting' | 'running' | 'stopping' | 'failed';

export interface FleetPowerView {
  phase: FleetPowerPhase;
  /** Bereite und gemietete Karten. */
  ready: number;
  total: number;
  message: string;
}
