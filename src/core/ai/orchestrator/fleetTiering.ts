/**
 * audioMONASTRY · Tiering je Vast-Rolle (Betreiber 2026-12-15, SSOT Kap. 1 Punkt 6)
 * ==================================================================================
 * Betreiber 2026-12-16 (präzisiert): Alle Rollen bleiben provisioniert. Eine generierende
 * Rolle darf im Standby der App gestoppt gehalten werden (Instanz gestoppt, nicht gelöscht)
 * und bei Bedarf wieder hochfahren – aber nur, wenn sie aus diesem gestoppten Zustand
 * nachweislich in höchstens 60 s bereit ist (music, studio, voice: 120 s, Betreiber 2026-12-30). Alle anderen Rollen
 * bleiben an. Eine unbekannte Bereitzeit gilt als zu langsam: always-on.
 *
 * Nur Entscheidungslogik, keine Starts. Quelle der Werte:
 * `deploy/gpu/pod-fleet.json` (`pods[].tiering`, `visPod.tiering`).
 */
import podFleet from '../../../../deploy/gpu/pod-fleet.json';

export type FleetStartMode = 'on-demand' | 'always-on';

/** Höchste gemessene Bereitzeit aus dem gestoppten Zustand (inklusiv) für Start auf Abruf; je Rolle über `maxReadySeconds` anhebbar. */
export const ON_DEMAND_MAX_READY_SECONDS = 60;

export interface RoleTiering {
  /** Gewünschter Modus aus der Flottenkonfiguration. */
  startMode: FleetStartMode;
  /** Gemessene Zeit bis `/ready` in Sekunden; null = nicht gemessen. */
  measuredReadySeconds: number | null;
  /** Vom Betreiber freigegebene eigene Grenze dieser Rolle (Sekunden); fehlt = `ON_DEMAND_MAX_READY_SECONDS`. */
  maxReadySeconds?: number;
}

export interface TieringDecision {
  role: string;
  configured: FleetStartMode;
  effective: FleetStartMode;
  measuredReadySeconds: number | null;
  reason: string;
}

const readyLimit = (tiering: RoleTiering): number => tiering.maxReadySeconds ?? ON_DEMAND_MAX_READY_SECONDS;

/** Regel: Abruf nur bei gemessener Bereitzeit bis zur Grenze der Rolle (Standard 60 s); sonst und bei unbekannt always-on. */
export function effectiveStartMode(tiering: RoleTiering): FleetStartMode {
  if (tiering.startMode !== 'on-demand') return 'always-on';
  const ready = tiering.measuredReadySeconds;
  if (ready === null || !Number.isFinite(ready) || ready < 0) return 'always-on';
  return ready <= readyLimit(tiering) ? 'on-demand' : 'always-on';
}

export function decideTiering(role: string, tiering: RoleTiering): TieringDecision {
  const effective = effectiveStartMode(tiering);
  const ready = tiering.measuredReadySeconds;
  let reason: string;
  if (tiering.startMode !== 'on-demand') reason = 'always-on konfiguriert';
  else if (ready === null || !Number.isFinite(ready) || ready < 0) reason = 'Bereitzeit unbekannt – always-on';
  else if (effective === 'on-demand') reason = `Bereitzeit ${ready} s ≤ ${readyLimit(tiering)} s – gestoppt halten, Start auf Abruf`;
  else reason = `Bereitzeit ${ready} s > ${readyLimit(tiering)} s – always-on`;
  return { role, configured: tiering.startMode, effective, measuredReadySeconds: ready ?? null, reason };
}

interface FleetPodTiering { role: string; tiering?: RoleTiering }

/**
 * Darf der Lifecycle-Worker diese Rolle im Leerlauf stoppen? Dann ist sie auf Abruf: nicht
 * erreichbar heißt „startet bei Bedarf“, nicht „ausgefallen“. Heute für alle Rollen false.
 */
export function isOnDemandPod(role: string): boolean {
  return fleetTieringDecisions().some((d) => d.role === role && d.effective === 'on-demand');
}

/** Entscheidung für alle acht Rollen aus `pod-fleet.json`; fehlende Angabe = always-on. */
export function fleetTieringDecisions(
  pods: readonly FleetPodTiering[] = [
    ...(podFleet.pods as FleetPodTiering[]),
    podFleet.visPod as FleetPodTiering,
  ],
): TieringDecision[] {
  return pods.map((pod) => decideTiering(pod.role, pod.tiering ?? { startMode: 'always-on', measuredReadySeconds: null }));
}
