import { useEffect, useLayoutEffect, useRef } from 'react';
import { subscribePluginSettings } from '../utils/pluginSettingsEvents';

/**
 * Offenes Terminal folgt dem Session-Stand: ruft `apply` mit dem neuen Stand
 * (bzw. dem `section`-Teil), wenn ein Settings-Update für `pluginId` vom Server
 * kommt (Undo/Redo, KI-Delegation, anderer Halter). Gleiche Stände werden
 * übersprungen; eigene Schreibvorgänge kommen gar nicht an (siehe
 * pluginSettingsEvents). Schreibt das Terminal den übernommenen Stand zurück,
 * verwirft der Store ihn als unverändert – keine Schleife.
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
    return subscribePluginSettings(pluginId, (settings) => {
      if (!settings) return;
      const part = section ? settings[section] : settings;
      if (!part || typeof part !== 'object' || Array.isArray(part)) return;
      let json: string;
      try { json = JSON.stringify(part); } catch { return; }
      if (json === last) return;
      last = json;
      applyRef.current(part as T);
    });
  }, [pluginId, section]);
}
