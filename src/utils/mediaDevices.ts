/**
 * audioMONASTRY · MediaDevices-Adapter (Plattform-Kapsel)
 * ========================================================
 * Kapselt getUserMedia/enumerateDevices. Alle Komponenten (Recorder, Voice,
 * Settings) laufen über diesen Adapter – kein direkter navigator-Zugriff in
 * den Kernmodulen (Interface-Boundary-Regel 1.1).
 */

export async function requestUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
    throw new Error('getUserMedia wird von diesem Browser nicht unterstützt.');
  }
  return globalThis.navigator.mediaDevices.getUserMedia(constraints);
}

export async function enumerateMediaDevices(): Promise<MediaDeviceInfo[]> {
  if (!globalThis.navigator?.mediaDevices?.enumerateDevices) return [];
  try {
    return await globalThis.navigator.mediaDevices.enumerateDevices();
  } catch {
    return [];
  }
}

/** Gibt es eine Geräteliste (enumerateDevices) in diesem Browser? */
export function hasMediaDeviceList(): boolean {
  return typeof globalThis.navigator?.mediaDevices?.enumerateDevices === 'function';
}

/** Meldet Geräteänderungen (An-/Abstecken); gibt eine Abmeldefunktion zurück, oder null ohne Unterstützung. */
export function onMediaDeviceChange(cb: () => void): (() => void) | null {
  const md = globalThis.navigator?.mediaDevices;
  if (!md || typeof md.addEventListener !== 'function') return null;
  md.addEventListener('devicechange', cb);
  return () => md.removeEventListener('devicechange', cb);
}
