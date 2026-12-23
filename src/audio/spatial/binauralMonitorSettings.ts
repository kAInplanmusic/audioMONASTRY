/**
 * Privater Binaural-Monitor-Stand (TODO 5.2): nie in der Session. Nur die
 * Lautstärke ist eine persönliche Einstellung und überlebt das Neuladen. Kein Rückweg ins Main/PA, Visuals unberührt.
 */
import { storageGetJson, storageSetJson } from '../../utils/storage';

const VOLUME_KEY = 'audiomonastry_binaural_volume';

export interface BinauralMonitorSettings { enabled: boolean; volume: number; yaw: number }

function savedVolume(): number {
  const v = storageGetJson<unknown>(VOLUME_KEY);
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.8;
}

let current: BinauralMonitorSettings = { enabled: false, volume: savedVolume(), yaw: 0 };
const listeners = new Set<(s: BinauralMonitorSettings) => void>();

export function getBinauralMonitorSettings(): BinauralMonitorSettings { return { ...current }; }

export function setBinauralMonitorSettings(patch: Partial<BinauralMonitorSettings>): void {
  const next = { ...current };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.volume === 'number' && Number.isFinite(patch.volume)) next.volume = Math.max(0, Math.min(1, patch.volume));
  if (typeof patch.yaw === 'number' && Number.isFinite(patch.yaw)) next.yaw = ((patch.yaw + 180) % 360 + 360) % 360 - 180;
  if (next.volume !== current.volume) storageSetJson(VOLUME_KEY, next.volume);
  current = next;
  for (const l of listeners) l({ ...current });
}

export function subscribeBinauralMonitorSettings(listener: (s: BinauralMonitorSettings) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
