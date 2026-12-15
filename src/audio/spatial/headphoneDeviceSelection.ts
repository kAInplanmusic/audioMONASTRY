/**
 * TODO 5.2 / G7: private Kopfhörer-Geräteauswahl je Browser.
 *
 * - Nur Arbeitsspeicher (AGENTS.md 2.2): keine Ablage auf dem Gerät, keine Session.
 * - Wirkt ausschließlich auf den eigenen Binaural-Monitor (🎧 3D); Main-Monitor,
 *   Main/PA und andere Nutzer bleiben unberührt.
 * - Fähigkeitsprüfung: ohne `HTMLMediaElement.setSinkId` gibt es keine Auswahl,
 *   die Oberfläche zeigt dann einen ehrlichen Hinweis.
 * - Verschwindet das gewählte Gerät (`devicechange`), fällt die Auswahl auf
 *   Standard zurück und setzt einen Hinweis.
 */
export interface HeadphoneOutputDevice { deviceId: string; label: string }

export interface HeadphoneSelectionState {
  supported: boolean;
  devices: readonly HeadphoneOutputDevice[];
  /** Gewähltes Gerät; `null` = Standard (folgt dem Monitor-Ausgang). */
  selectedId: string | null;
  /** Tatsächlich aktives eigenes Ausgabegerät des Binaural-Monitors. */
  activeId: string | null;
  notice: string | null;
}

type Listener = (s: HeadphoneSelectionState) => void;

let state: HeadphoneSelectionState = { supported: false, devices: [], selectedId: null, activeId: null, notice: null };
const listeners = new Set<Listener>();
let deviceChangeAttached: (() => void) | null = null;

function emit(patch: Partial<HeadphoneSelectionState>): void {
  state = { ...state, ...patch };
  const snapshot = getHeadphoneSelection();
  for (const l of listeners) l(snapshot);
}

/** Kann dieser Browser Audio auf ein gewähltes Gerät legen? */
export function supportsAudioOutputSelection(): boolean {
  if (typeof HTMLMediaElement === 'undefined') return false;
  return typeof (HTMLMediaElement.prototype as HTMLMediaElement & { setSinkId?: unknown }).setSinkId === 'function';
}

function mediaDevices(): MediaDevices | null {
  const md = typeof navigator !== 'undefined' ? (navigator.mediaDevices as MediaDevices | undefined) : undefined;
  return md && typeof md.enumerateDevices === 'function' ? md : null;
}

/** Liest die Ausgabegeräte (ohne Standard/Kommunikations-Pseudogeräte). */
export async function listHeadphoneOutputs(): Promise<HeadphoneOutputDevice[]> {
  const md = mediaDevices();
  if (!md) return [];
  const all = await md.enumerateDevices();
  let n = 0;
  return all
    .filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
    .map((d) => ({ deviceId: d.deviceId, label: d.label || `Ausgabegerät ${++n}` }));
}

/** Geräteliste neu lesen; ein verschwundenes gewähltes/aktives Gerät fällt auf Standard zurück. */
export async function refreshHeadphoneOutputs(): Promise<void> {
  const supported = supportsAudioOutputSelection() && !!mediaDevices();
  if (!supported) { emit({ supported: false, devices: [], selectedId: null }); return; }
  let devices: HeadphoneOutputDevice[];
  try { devices = await listHeadphoneOutputs(); } catch { devices = []; }
  const lost = state.selectedId !== null && !devices.some((d) => d.deviceId === state.selectedId);
  emit(lost
    ? { supported, devices, selectedId: null, notice: 'Kopfhörergerät nicht mehr verfügbar – zurück auf Standard.' }
    : { supported, devices });
}

/** Startet die Gerätebeobachtung; Rückgabe beendet sie, wenn kein Abonnent mehr da ist. */
export function watchHeadphoneOutputs(): () => void {
  const md = mediaDevices();
  if (md && !deviceChangeAttached && typeof md.addEventListener === 'function') {
    const onChange = () => { void refreshHeadphoneOutputs(); };
    md.addEventListener('devicechange', onChange);
    deviceChangeAttached = () => md.removeEventListener('devicechange', onChange);
  }
  void refreshHeadphoneOutputs();
  return () => {
    if (listeners.size === 0 && deviceChangeAttached) { deviceChangeAttached(); deviceChangeAttached = null; }
  };
}

export function getHeadphoneSelection(): HeadphoneSelectionState {
  return { ...state, devices: [...state.devices] };
}

export function selectHeadphoneOutput(deviceId: string | null): void {
  const id = deviceId && state.devices.some((d) => d.deviceId === deviceId) ? deviceId : null;
  if (id === state.selectedId) return;
  emit({ selectedId: id, notice: null });
}

/** Vom Monitor gemeldet: eigenes Gerät läuft (`id`) oder nicht mehr (`null`). */
export function setActiveHeadphoneOutput(id: string | null): void {
  if (id === state.activeId) return;
  emit({ activeId: id });
}

/** Start auf dem gewählten Gerät gescheitert: sauber auf Standard zurück, mit Hinweis. */
export function failHeadphoneOutput(reason: string): void {
  emit({ selectedId: null, activeId: null, notice: `Kopfhörergerät nicht nutzbar (${reason}) – zurück auf Standard.` });
}

export function subscribeHeadphoneSelection(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Nur für Tests: Modulzustand zurücksetzen. */
export function resetHeadphoneSelectionForTests(): void {
  if (deviceChangeAttached) { deviceChangeAttached(); deviceChangeAttached = null; }
  listeners.clear();
  state = { supported: false, devices: [], selectedId: null, activeId: null, notice: null };
}
