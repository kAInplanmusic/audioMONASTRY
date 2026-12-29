/**
 * Privater Binaural-Monitor-Stand (TODO 5.2): nie in der Session. Lautstärke und
 * Raumanteil sind persönliche Einstellungen und überleben das Neuladen; das
 * Kopfprofil liegt nur im Arbeitsspeicher. Kein Rückweg ins Main/PA, Visuals unberührt.
 */
import { hrirSetFromSofa, type SofaSource } from '../../core/spatial/v2/hrir/sofaHrirSet';
import { storageGetJson, storageSetJson } from '../../utils/storage';

const VOLUME_KEY = 'audiomonastry_binaural_volume';
const ROOM_KEY = 'audiomonastry_binaural_room';

export interface BinauralMonitorSettings {
  enabled: boolean; volume: number; yaw: number;
  /** Raumanteil 0..1 (0 = nur Direktschall). */
  room: number;
  /** Eigenes Kopfprofil, `null` = Standardkopf. */
  head: SofaSource | null;
  headName: string | null;
}

const clamp01 = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback);

let current: BinauralMonitorSettings = {
  enabled: false, volume: clamp01(storageGetJson<unknown>(VOLUME_KEY), 0.8), yaw: 0,
  room: clamp01(storageGetJson<unknown>(ROOM_KEY), 0), head: null, headName: null,
};
const listeners = new Set<(s: BinauralMonitorSettings) => void>();

export function getBinauralMonitorSettings(): BinauralMonitorSettings { return { ...current }; }

export function setBinauralMonitorSettings(patch: Partial<BinauralMonitorSettings>): void {
  const next = { ...current };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  next.volume = clamp01(patch.volume, next.volume);
  next.room = clamp01(patch.room, next.room);
  if (typeof patch.yaw === 'number' && Number.isFinite(patch.yaw)) next.yaw = ((patch.yaw + 180) % 360 + 360) % 360 - 180;
  if (patch.head !== undefined) { next.head = patch.head; next.headName = patch.head ? patch.headName ?? null : null; }
  if (next.volume !== current.volume) storageSetJson(VOLUME_KEY, next.volume);
  if (next.room !== current.room) storageSetJson(ROOM_KEY, next.room);
  current = next;
  for (const l of listeners) l({ ...current });
}

export function subscribeBinauralMonitorSettings(listener: (s: BinauralMonitorSettings) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** SOFA-Datei lesen und prüfen; wirft mit verständlichem Grund, ohne das bisherige Profil zu ändern. */
export async function loadHeadProfile(name: string, data: ArrayBuffer): Promise<void> {
  const { File: Hdf5File } = await import('jsfive');
  let file: SofaSource;
  try { file = new Hdf5File(data, name) as unknown as SofaSource; } catch { throw new Error('Das ist keine SOFA-Datei'); }
  hrirSetFromSofa(file, 48000);
  setBinauralMonitorSettings({ head: file, headName: name });
}
