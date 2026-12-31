/**
 * audioMONASTRY · Rollenzustand der KI-Flotte im Client (TODO 3.5)
 * ================================================================
 * EINE gemeinsame Quelle für den Zustand jeder Pod-Rolle im Browser. Plugins
 * lesen sie über `useAiRoleStatus` (src/hooks/useAiRoleStatus.ts); es gibt
 * keine Kopien je Plugin. Der Zustand stammt ausschließlich vom Server
 * (`GET /api/ai/fleet/status`) und liegt nur im Speicher – nichts im
 * Browser-Speicher. Keine Secrets: der Statusbericht enthält keine Schlüssel.
 *
 * Abgeleitete Zustände je Rolle:
 *   ready         – bereit
 *   standby       – nicht gestartet, startet beim ersten Auftrag (Lazy-Wake)
 *   starting      – startet
 *   outOfRotation – nach fehlgeschlagenem Health-Check aus dem Router genommen
 *                   (`POD_OUT_OF_ROTATION`, `podHealth`)
 *   off           – aus (globaler Schalter, Routing-Schalter, Start blockiert/fehlgeschlagen)
 *   sim           – Simulation (CPU-Fallback, keine echte Erzeugung)
 *   unknown       – Status noch nicht geladen
 *
 * Erzeuge-Buttons werden bei off/outOfRotation/sim deaktiviert, mit Begründung.
 */

export type AiPodRole = 'brain' | 'ears' | 'voice' | 'music' | 'studio' | 'audio-brain' | 'song' | 'vis';
export type AiRoleState = 'ready' | 'standby' | 'starting' | 'outOfRotation' | 'off' | 'sim' | 'unknown';

export interface AiRoleInfo {
  role: AiPodRole;
  state: AiRoleState;
  label: string;
  reason: string | null;
}

/** Ausschnitt aus `GET /api/ai/fleet/status`, den der Client auswertet. */
export interface FleetStatusSnapshot {
  aiMode?: string;
  podStartTriggers?: {
    mode?: string;
    pods?: Array<{ pod?: string; state?: string; block?: string | null; error?: string | null }>;
  };
  podHealth?: { roles?: Record<string, { inRotation?: boolean; standby?: boolean; lastError?: string | null }> };
  roleRouting?: Record<string, { setting?: string; effective?: string }>;
  /** Startknopf: während des Starts sind fertige Karten schon nutzbar, die übrigen laden noch. */
  power?: { phase?: string };
}

/** Welche Pod-Rollen eine Erzeuge-Funktion braucht. */
export const AI_FUNCTION_ROLES = {
  song: ['song'],
  voice: ['voice'],
  sound: ['voice'],
  stem: ['studio'],
  dropAudio: ['music'],
} as const satisfies Record<string, readonly AiPodRole[]>;

export type AiFunctionId = keyof typeof AI_FUNCTION_ROLES;

const LABELS: Record<AiRoleState, string> = {
  ready: 'bereit',
  standby: 'startet bei Bedarf',
  starting: 'startet',
  outOfRotation: 'aus Rotation',
  off: 'aus',
  sim: 'Simulation',
  unknown: 'Status unbekannt',
};

const BLOCKING: ReadonlySet<AiRoleState> = new Set(['off', 'outOfRotation', 'sim']);

function info(role: AiPodRole, state: AiRoleState, reason: string | null = null): AiRoleInfo {
  return { role, state, label: LABELS[state], reason };
}

/** Reine Ableitung des Zustands einer Rolle aus dem Server-Statusbericht. */
export function deriveAiRoleState(status: FleetStatusSnapshot | null, role: AiPodRole): AiRoleInfo {
  if (!status) return info(role, 'unknown');
  if (status.aiMode === 'off') return info(role, 'off', 'KI ist global ausgeschaltet.');
  const route = status.roleRouting?.[role]?.effective;
  if (route === 'off') return info(role, 'off', `Rolle ${role} ist per Routing-Schalter aus.`);
  if (route === 'sim' || status.aiMode === 'pseudo-gpu') {
    return info(role, 'sim', `Rolle ${role} läuft in der Simulation – keine echte Erzeugung.`);
  }
  const health = status.podHealth?.roles?.[role];
  if (health && health.inRotation === false && !health.standby) {
    return info(role, 'outOfRotation', `Rolle ${role} ist nach fehlgeschlagenem Health-Check aus der Rotation genommen`
      + (health.lastError ? ` (${health.lastError}).` : '.'));
  }
  const triggers = status.podStartTriggers;
  if (!triggers || triggers.mode !== 'pods') return info(role, 'ready');
  const pod = triggers.pods?.find((p) => p.pod === role);
  if (health?.standby && pod?.state !== 'starting') return info(role, 'standby'); // im Leerlauf gestoppt, lokaler Stand hinkt nach
  switch (pod?.state) {
    case 'ready': return info(role, 'ready');
    case 'starting': return info(role, 'starting', `Rolle ${role} startet – der Auftrag wartet auf den Pod.`);
    case 'failed':
      if (status.power?.phase === 'starting') return { ...info(role, 'off', 'Die Karte dafür lädt noch.'), label: 'lädt noch' };
      return info(role, 'off', `Start der Rolle ${role} fehlgeschlagen${pod.error ? `: ${pod.error}` : '.'}`);
    case 'blocked':
      return info(role, 'off', `Start der Rolle ${role} gesperrt${pod.block ? ` (${pod.block})` : ''}${pod.error ? `: ${pod.error}` : '.'}`);
    default: return info(role, 'standby');
  }
}

export interface AiFunctionAvailability {
  disabled: boolean;
  reason: string | null;
  roles: AiRoleInfo[];
}

/** Ob eine Erzeuge-Funktion bedienbar ist; deaktiviert mit klarer Begründung. */
export function aiFunctionAvailability(status: FleetStatusSnapshot | null, fn: AiFunctionId): AiFunctionAvailability {
  const roles = AI_FUNCTION_ROLES[fn].map((role) => deriveAiRoleState(status, role));
  const blocked = roles.find((r) => BLOCKING.has(r.state));
  return { disabled: Boolean(blocked), reason: blocked?.reason ?? null, roles };
}

// --- gemeinsamer Store (nur Speicher) ---------------------------------------

const POLL_MS = 10_000;
let snapshot: FleetStatusSnapshot | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let fetcher: () => Promise<FleetStatusSnapshot | null> = async () => {
  if (typeof fetch !== 'function') return null;
  const resp = await fetch('/api/ai/fleet/status');
  return resp.ok ? (await resp.json()) as FleetStatusSnapshot : null;
};

export async function refreshAiRoleStatus(): Promise<void> {
  try {
    const next = await fetcher();
    if (next) {
      snapshot = next;
      for (const l of [...listeners]) l();
    }
  } catch {
    // Netzfehler: letzter Stand bleibt; der Server prüft jeden Auftrag ohnehin selbst.
  }
}

export function subscribeAiRoleStatus(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && !timer) {
    void refreshAiRoleStatus();
    timer = setInterval(() => void refreshAiRoleStatus(), POLL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function getAiRoleStatusSnapshot(): FleetStatusSnapshot | null {
  return snapshot;
}

/** Nur für Tests. */
export function __setAiRoleStatusForTest(next: FleetStatusSnapshot | null, nextFetcher?: () => Promise<FleetStatusSnapshot | null>): void {
  snapshot = next;
  if (nextFetcher) fetcher = nextFetcher;
  for (const l of [...listeners]) l();
}
