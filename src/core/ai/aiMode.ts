/**
 * KI-Schalter der Session (Betreiber 2026-12-29).
 *
 * „KI an“ erlaubt die Vast-Flotte (`on-no-visuals`), „KI aus“ heißt lokaler Ersatz
 * (`pseudo-gpu`). Schalten darf nur der Mixer-Halter; der Server entscheidet und
 * verteilt den Stand per `ai-switch` an alle. Visuals haben ihren eigenen Schalter
 * im Kopf (`src/core/visual/visualsSwitch.ts`).
 */
import { parseAiOperatingMode, setAiOperatingMode, type AiOperatingMode } from './aiGate';

export const aiSwitchedOn = (mode: AiOperatingMode): boolean => mode === 'on-no-visuals' || mode === 'on-with-visuals';

/** Stand vom Server übernehmen (`ai-switch`). */
export function applyServerAiMode(data: unknown): void {
  const mode = parseAiOperatingMode(String((data as { mode?: unknown } | null)?.mode ?? ''));
  if (mode) setAiOperatingMode(mode, { source: 'server' });
}

/** Umschalten anfragen; liefert `null` bei Erfolg, sonst den Grund für die Anzeige. */
export async function requestAiSwitch(on: boolean): Promise<string | null> {
  try {
    const response = await fetch('/api/ai/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: on ? 'on-no-visuals' : 'pseudo-gpu', source: 'ui-switch' }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) { applyServerAiMode(body); return null; }
    const error = (body as { error?: unknown } | null)?.error;
    return typeof error === 'string' ? error : 'KI-Schalter: Server hat abgelehnt.';
  } catch {
    return 'KI-Schalter: Server nicht erreichbar.';
  }
}
