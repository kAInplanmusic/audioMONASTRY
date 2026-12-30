import { useEffect, useState } from 'react';
import { readPluginTransport } from '../core/session/pluginTransport';

/** ▶/■-Stand eines Plugins aus der Session (UI-Takt). */
export function usePluginPlaying(id: string, enabled = true): boolean {
  const [playing, setPlaying] = useState(() => readPluginTransport(id).playing);
  useEffect(() => {
    if (!enabled) return;
    const t = window.setInterval(() => setPlaying(readPluginTransport(id).playing), 500);
    return () => window.clearInterval(t);
  }, [id, enabled]);
  return playing;
}
