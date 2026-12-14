import { useEffect, useLayoutEffect, useRef } from 'react';
import { subscribePluginSettings } from '../utils/pluginSettingsEvents';
import { AUTOMATION_RECEIVE_FRAME_MS, AutomationReceiveRamp } from '../core/automation/receiveSmoothing';

/**
 * Offenes Terminal folgt dem Session-Stand: ruft `apply` mit dem neuen Stand
 * (bzw. dem `section`-Teil), wenn ein Settings-Update für `pluginId` vom Server
 * kommt (Undo/Redo, KI-Delegation, anderer Halter, Automations-Wiedergabe).
 * Gleiche Stände werden übersprungen; eigene Terminal-Schreibvorgänge kommen
 * gar nicht an (siehe pluginSettingsEvents). Schreibt das Terminal den
 * übernommenen Stand zurück, verwirft der Store ihn als unverändert – keine
 * Schleife.
 *
 * J4: Werte aktiver Automations-Lanes kommen bei Empfängern nur mit 10 Hz;
 * sie werden über `AutomationReceiveRamp` (100 ms, 50 Hz Steuertakt per Timer,
 * nie im Audio-Thread) gerampt. Stände der eigenen Wiedergabe (`meta.local`)
 * sind schon geglättet und gehen direkt durch.
 */
export function useLivePluginSettings<T = Record<string, unknown>>(
  pluginId: string,
  apply: (settings: T) => void,
  opts: { section?: string } = {},
): void {
  const applyRef = useRef(apply);
  useLayoutEffect(() => { applyRef.current = apply; });
  const { section } = opts;
  useEffect(() => {
    let last: string | null = null;
    let applied: Record<string, unknown> | null = null;
    const ramp = new AutomationReceiveRamp();
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = (): void => { if (timer !== null) { clearInterval(timer); timer = null; } };
    const deliver = (full: Record<string, unknown>): void => {
      applied = full;
      const part = section ? full[section] : full;
      if (!part || typeof part !== 'object' || Array.isArray(part)) return;
      let json: string;
      try { json = JSON.stringify(part); } catch { return; }
      if (json === last) return;
      last = json;
      applyRef.current(part as T);
    };
    const off = subscribePluginSettings(pluginId, (settings, meta) => {
      if (!settings) return;
      if (meta?.local) { ramp.cancel(settings); stopTimer(); deliver(settings); return; }
      deliver(ramp.start(applied, settings, Date.now()));
      if (!ramp.active) { stopTimer(); return; }
      if (timer === null) {
        timer = setInterval(() => {
          const frame = ramp.frameAt(Date.now());
          if (frame) deliver(frame);
          if (!ramp.active) stopTimer();
        }, AUTOMATION_RECEIVE_FRAME_MS);
      }
    });
    return () => { stopTimer(); off(); };
  }, [pluginId, section]);
}
