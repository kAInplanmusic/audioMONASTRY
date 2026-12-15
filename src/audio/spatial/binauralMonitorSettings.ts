/**
 * Privater Binaural-Monitor-Stand je Browser (TODO 5.2): nur Arbeitsspeicher,
 * nie Session/Gerät. Kein Rückweg ins Main/PA, Visuals unberührt.
 */
export interface BinauralMonitorSettings { enabled: boolean; volume: number; yaw: number }

let current: BinauralMonitorSettings = { enabled: false, volume: 0.8, yaw: 0 };
const listeners = new Set<(s: BinauralMonitorSettings) => void>();

export function getBinauralMonitorSettings(): BinauralMonitorSettings { return { ...current }; }

export function setBinauralMonitorSettings(patch: Partial<BinauralMonitorSettings>): void {
  const next = { ...current };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.volume === 'number' && Number.isFinite(patch.volume)) next.volume = Math.max(0, Math.min(1, patch.volume));
  if (typeof patch.yaw === 'number' && Number.isFinite(patch.yaw)) next.yaw = ((patch.yaw + 180) % 360 + 360) % 360 - 180;
  current = next;
  for (const l of listeners) l({ ...current });
}

export function subscribeBinauralMonitorSettings(listener: (s: BinauralMonitorSettings) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
