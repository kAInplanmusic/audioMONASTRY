/**
 * audioMONASTRY · Client des Pod-Renderers (V3, Betreiber 2026-12-16)
 * ===================================================================
 * Spricht ausschließlich mit der eigenen App (`/api/visual/pod/*`), nie mit dem Pod
 * oder Vast; der Pod-Token bleibt serverseitig. Ist der Pod nicht verdrahtet oder nicht
 * bereit, liefert `start` `false` und der Browser-Renderer bleibt der Fallback.
 *
 * Feature-Sender: liest die bereits vorhandenen Analyser-Werte (VisualFeatureBus im
 * RAF-Takt der Overlay-Schleife), drosselt auf 30 Hz und sendet nie zwei Sets parallel –
 * kein zusätzlicher Code auf dem Audio-Thread, keine Warteschlange.
 */
import type { AudioFeatures } from '../core/visual/types';

export type VisPodMode = 'pod' | 'browser';
export const VIS_FEATURE_HZ = 30;

export interface VisPodClientOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  featureHz?: number;
}

export interface VisPodClient {
  /** true = Pod liefert /visual-out; false = Browser-Fallback. Wirft nie. */
  start(config?: Record<string, unknown>): Promise<boolean>;
  stop(): Promise<void>;
  control(kind: 'effects' | 'look' | 'phase', body: Record<string, unknown>): Promise<boolean>;
  /** Aus der Render-Schleife aufrufen; sendet höchstens mit `featureHz`. */
  pushFeatures(features: AudioFeatures, extra?: { beatPhase?: number; barPhase?: number }): boolean;
  readonly active: boolean;
}

export function createVisPodClient(options: VisPodClientOptions = {}): VisPodClient {
  const fetchImpl = options.fetchImpl ?? (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
  const now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const minInterval = 1000 / Math.min(60, Math.max(1, options.featureHz ?? VIS_FEATURE_HZ));
  let active = false;
  let inFlight = false;
  let lastSent = -Infinity;
  let generation = 0;

  const post = async (path: string, body?: unknown): Promise<Response | null> => {
    if (!fetchImpl) return null;
    try {
      return await fetchImpl(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      return null;
    }
  };

  return {
    get active() { return active; },
    async start(config = {}) {
      const gen = ++generation;
      const res = await post('/api/visual/pod/start', config);
      const ok = Boolean(res?.ok);
      // Ein inzwischen erfolgtes stop() gewinnt.
      if (gen !== generation) return false;
      active = ok;
      return ok;
    },
    async stop() {
      generation += 1;
      const wasActive = active;
      active = false;
      if (wasActive) await post('/api/visual/pod/stop');
    },
    async control(kind, body) {
      if (!active) return false;
      const res = await post(`/api/visual/pod/control/${kind}`, body);
      return Boolean(res?.ok);
    },
    pushFeatures(features, extra) {
      if (!active || inFlight) return false;
      const at = now();
      if (at - lastSent < minInterval) return false;
      lastSent = at;
      inFlight = true;
      const payload = {
        bass: features.bass, mid: features.mid, treble: features.treble,
        rms: features.rms, onset: features.onset, energy: features.energy, bpm: features.bpm,
        ...(extra ?? {}),
      };
      void post('/api/visual/pod/features', payload).finally(() => { inFlight = false; });
      return true;
    },
  };
}
