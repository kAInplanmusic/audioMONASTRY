/**
 * Provider-Auswahl. Die Vast-Steuerebene (mieten, starten, stoppen, löschen,
 * Guthaben) liegt ausschließlich beim eigenen Lifecycle-Worker
 * (`scripts/vast-lifecycle-worker.py`, Betreiber 2026-12-16). Der App-Server
 * hält keinen Vast-Schlüssel und ruft die Vast-API nie auf; er meldet nur
 * Signale (Aktivität, Warteschlangen, Weckwunsch) über `/api/ai/fleet/status`.
 */
import providerConfig from '../../../../deploy/gpu-provider.json';
function env(name: string): string {
  return typeof process === 'undefined' ? '' : (process.env[name] ?? '').trim();
}
export function usesVast(): boolean {
  const provider = env('AI_GPU_PROVIDER') || providerConfig.provider;
  if (provider !== 'vast') throw new Error('Unknown GPU provider');
  return true;
}
