/**
 * TODO 3.5: gemeinsamer Hook für den Rollenzustand der KI-Flotte. Alle Plugins
 * lesen denselben Store (src/core/ai/aiRoleStatus.ts) – keine Kopien je Plugin,
 * nichts im Browser-Speicher.
 */
import React, { useSyncExternalStore } from 'react';
import {
  aiFunctionAvailability,
  getAiRoleStatusSnapshot,
  subscribeAiRoleStatus,
  type AiFunctionAvailability,
  type AiFunctionId,
} from '../core/ai/aiRoleStatus';

export function useAiFunctionAvailability(fn: AiFunctionId): AiFunctionAvailability {
  const status = useSyncExternalStore(subscribeAiRoleStatus, getAiRoleStatusSnapshot, getAiRoleStatusSnapshot);
  return aiFunctionAvailability(status, fn);
}

/** Kompakte Zustandsanzeige der benötigten Rolle(n) mit kurzem Sperrgrund; der volle Grund steht im Tooltip. */
export function AiRoleBadge({ availability }: { availability: AiFunctionAvailability }): React.ReactElement {
  const text = availability.roles.map((r) => `${r.role}: ${r.label}`).join(' · ');
  // „Start gesperrt (Budget): Preis für Pod … fehlt; …“: die Einzelheiten hinter dem Doppelpunkt sprengten die Bedienflächen.
  const short = availability.reason && availability.reason.length > 90 ? availability.reason.split(/[:;]/)[0] : availability.reason;
  return (
    <span className="am-lbl" role="status" data-ai-role-state={availability.roles.map((r) => r.state).join(',')}
      title={availability.reason ?? text}>
      {availability.disabled ? `KI offline – ${short}` : text}
    </span>
  );
}
