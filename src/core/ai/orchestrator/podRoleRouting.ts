/**
 * audioMONASTRY · Routing-Schalter je Pod-Rolle (TODO 3.6)
 * ========================================================
 * Je Rolle der Acht-Pod-Flotte ein Serverschalter `auto | off | sim | vast`.
 * `auto` (Default) folgt dem globalen Betriebsmodus aus `aiGate.ts`, der damit
 * als Rückfall kompatibel bleibt.
 *
 * Regeln (fail-closed, der Rollenschalter kann nur einengen):
 *   - Globaler Modus `off` ist der harte Kill-Schalter und gewinnt immer.
 *   - `off`  → die Rolle bekommt keine Aufträge und startet keinen Pod.
 *   - `sim`  → die Aufträge dieser Rolle laufen über den CPU-Fallback
 *              (PseudoGpuProvider); kein Vast-Aufruf, kein Pod-Start.
 *   - `vast` → echte GPU, aber nur, wenn der globale Modus GPU-Verkehr erlaubt
 *              (sonst wirkt der globale Modus: Simulation bzw. aus).
 *
 * Der Zustand ist flüchtig im Serverprozess (kein Gerät, kein Browser-Speicher);
 * der Client liest ihn über `GET /api/ai/fleet/status` (`roleRouting`).
 */
import { getAiOperatingMode, isGpuTrafficAllowed, visualsEnabled } from '../aiGate';
import { roleForTask } from './endpointRegistry';
import { POD_ROLE_IDS, podRoleFor, type PodRoleId } from './podRouting';
import type { AiTask } from './types';

export const POD_ROUTE_SETTINGS = ['auto', 'off', 'sim', 'vast'] as const;
export type PodRouteSetting = (typeof POD_ROUTE_SETTINGS)[number];
export type EffectivePodRoute = 'off' | 'sim' | 'vast';

const settings = new Map<PodRoleId, { route: PodRouteSetting; source: string }>();

export function isPodRoleId(value: unknown): value is PodRoleId {
  return typeof value === 'string' && (POD_ROLE_IDS as readonly string[]).includes(value);
}

export function podRouteSetting(pod: PodRoleId): PodRouteSetting {
  return settings.get(pod)?.route ?? 'auto';
}

/** Setzt den Schalter einer Rolle; `auto` entfernt den Eintrag. */
export function setPodRouteSetting(pod: PodRoleId, route: PodRouteSetting, source = 'api'): void {
  if (route === 'auto') settings.delete(pod);
  else settings.set(pod, { route, source });
}

/** Tatsächlich wirksame Route einer Rolle (Rollenschalter + globaler Rückfall). */
export function effectivePodRoute(pod: PodRoleId): EffectivePodRoute {
  const global = getAiOperatingMode();
  if (global === 'off') return 'off';
  const setting = podRouteSetting(pod);
  if (setting === 'off') return 'off';
  if (setting === 'sim') return 'sim';
  // Betreiber 2026-12-29: Visuals laufen auch bei „KI aus“; bei „KI an“ rechnet der vis-Pod zusätzlich DeReverb.
  if (pod === 'vis' && visualsEnabled()) return 'vast';
  return isGpuTrafficAllowed() ? 'vast' : 'sim';
}

/** true, wenn für diese Rolle GPU-Verkehr (Start, Wake, Auftrag) erlaubt ist. */
export function podRouteAllowsGpu(pod: PodRoleId): boolean {
  return effectivePodRoute(pod) === 'vast';
}

/** Pod, der einen Task ausführen würde (null = keine Pod-Rolle). */
export function podForTask(task: AiTask): PodRoleId | null {
  const role = roleForTask(task);
  return role ? podRoleFor(role, task) : null;
}

/** true, wenn der Task per Rollenschalter (nicht global) in die Simulation geht. */
export function taskRoutedToSim(task: AiTask): boolean {
  const pod = podForTask(task);
  return pod !== null && podRouteSetting(pod) === 'sim' && effectivePodRoute(pod) === 'sim';
}

/** true, wenn mindestens eine Rolle per Schalter auf Simulation steht. */
export function anyPodRoutedToSim(): boolean {
  return getAiOperatingMode() !== 'off' && [...settings.values()].some((s) => s.route === 'sim');
}

export function podRoleRoutingStatus(): Record<PodRoleId, { setting: PodRouteSetting; effective: EffectivePodRoute; source: string }> {
  return Object.fromEntries(POD_ROLE_IDS.map((pod) => [pod, {
    setting: podRouteSetting(pod),
    effective: effectivePodRoute(pod),
    source: settings.get(pod)?.source ?? 'global',
  }])) as Record<PodRoleId, { setting: PodRouteSetting; effective: EffectivePodRoute; source: string }>;
}

/** Nur für Tests. */
export function __resetPodRoleRouting(): void {
  settings.clear();
}
