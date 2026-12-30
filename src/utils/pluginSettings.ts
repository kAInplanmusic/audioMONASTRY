import { preserveMainSettings } from '../core/audio/backendMainProcessorSettings';
import { preserveAutomationSettings } from '../core/automation/automationSession';
import { webRTCManager } from './WebRTCManager';
import { storageGetJson } from './storage';
import { PluginSettingsStore, type PluginSettings } from '../core/session/pluginSettingsSync';
import { emitLocalPluginWrite, emitPluginSettings, subscribedPluginIds } from './pluginSettingsEvents';
import { setMasterLevelWriter } from '../core/session/masterLevelSession';
import {
  buildPluginPresetFile,
  importPluginPresetText,
  pluginPresetFileName,
  serializePluginPresetFile,
  type PresetParseResult,
} from '../core/session/pluginPresetFile';

export { mergeKnown } from '../core/session/pluginSettingsSync';

/**
 * Beständige Plugins – Browser-Anbindung des Speichers
 * (src/core/session/pluginSettingsSync.ts).
 *
 * Terminals nutzen nur drei Funktionen:
 *   readPluginSettings(id, alterSchlüssel?)  → Einstiegsstand beim Öffnen
 *   writePluginSettings(id, stand)           → bei jeder Änderung
 *   flushPluginSettings(id)                  → beim Verlassen (App ruft das)
 *
 * Der alte, nur lokale Gerätespeicher (z. B. 'eq-state') dient einmalig als
 * Startwert, solange die Session noch keinen Stand für das Plugin hat.
 */

/** Wird vom PluginManagerProvider gesetzt (zentraler Lock = Halter-Wahrheit). */
let holderCheck: (pluginId: string) => boolean = () => false;

export function setPluginSettingsHolderCheck(fn: (pluginId: string) => boolean): void {
  holderCheck = fn;
}

const store = new PluginSettingsStore({
  send: (pluginId, settings, generation, automated, baseRevision) => webRTCManager.sendPluginSettings(pluginId, settings, generation, automated, baseRevision),
  getGeneration: (pluginId) => webRTCManager.delegationProof(pluginId)?.generationId ?? null,
  isHolder: (pluginId) => holderCheck(pluginId),
  setTimer: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
});

const spatialSettingsListeners=new Set<(settings:PluginSettings|null)=>void>();
export function subscribeSpatialSettings(listener:(settings:PluginSettings|null)=>void):()=>void{
  spatialSettingsListeners.add(listener);
  return ()=>{spatialSettingsListeners.delete(listener);};
}
function notifySpatialSettings():void{
  const settings=store.read<PluginSettings>('spatial');
  spatialSettingsListeners.forEach(listener=>listener(settings));
}
/** Offene Terminals über einen vom Server übernommenen Stand informieren. */
function notifyPlugin(pluginId:string,meta?:{local?:boolean}):void{
  emitPluginSettings(pluginId,store.read<PluginSettings>(pluginId),meta);
  if(pluginId==='spatial')notifySpatialSettings();
}
function notifyAll():void{
  const ids=new Set([...subscribedPluginIds(),'spatial']);
  ids.forEach((id)=>notifyPlugin(id));
}

let started = false;

/** Einmal beim Start (main.tsx): Session-Stände empfangen, beim Schließen sichern. */
export function startPluginSettingsSync(): void {
  if (started) return;
  started = true;
  webRTCManager.onSessionFeedback((_message, event) => {
    if (event !== 'session-reset') return;
    store.reset();
    notifyAll();
  });
  webRTCManager.onSessionState((snapshot: unknown) => { store.acceptSnapshot(snapshot); notifyAll(); });
  webRTCManager.onPluginSettings((msg: { pluginId?: unknown }, answer) => {
    const id = String(msg?.pluginId ?? '');
    if (answer === 'offline') { store.connectionLost(); return; }
    if (answer === 'rejected') store.rejected(id);
    else if (answer === 'ack' ? store.acknowledge(id, msg) : store.accept(id, msg)) notifyPlugin(id);
  });
  window.addEventListener('pagehide', () => store.flushAll());
}

export interface PluginSettingsOptions {
  /** Bereich innerhalb eines Plugins (z. B. 'mpc' im syntisampler). */
  section?: string;
  /** Alter, nur lokaler Speicherschlüssel – einmaliger Startwert ohne Session-Stand. */
  legacyKey?: string;
}

export function readPluginSettings<T = PluginSettings>(pluginId: string, opts: PluginSettingsOptions = {}): T | null {
  return store.read<T>(pluginId, opts.section) ?? (opts.legacyKey ? storageGetJson<T>(opts.legacyKey) : null);
}

/** Eigene Bereiche neben dem Terminal-Stand: ▶/■, Uhr des Pults, Mastering-Kette und Lautsprecher-Ausgang (dspMONK). */
const SHARED_SECTIONS = ['transport', 'clock', 'suite', 'output'] as const;
/** Terminals speichern ihren ganzen Stand ohne Bereich; fremde Bereiche bleiben dabei stehen. */
function preserveSharedSections(next: object, previous: PluginSettings | null): object {
  let out = next;
  for (const section of SHARED_SECTIONS) {
    if (previous && section in previous && !Object.hasOwn(out, section)) out = { ...out, [section]: previous[section] };
  }
  return out;
}

export function writePluginSettings(pluginId: string, settings: object, opts: PluginSettingsOptions = {}): void {
  const previous = store.read<PluginSettings>(pluginId);
  const next = opts.section ? settings
    : preserveSharedSections(preserveAutomationSettings(preserveMainSettings(pluginId, settings, previous), previous), previous);
  store.write(pluginId, next as PluginSettings, opts.section);
  emitLocalPluginWrite(pluginId);
}

/**
 * TODO 3.5: Master-Lautstärke aus einer Quelle – Pult-Master (`mixer.desk.master`) und
 * masterMONK-Gain (`master.backendMain.gain`) landen nur im Session-Stand (Store prüft
 * Halter/Delegation). `masterVolumeDb` wird dabei durch `gain` ersetzt (eine Einstellung).
 */
setMasterLevelWriter({
  deskMaster(level) {
    const desk = store.read<PluginSettings>('mixer', 'desk') ?? {};
    writePluginSettings('mixer', { ...desk, master: level }, { section: 'desk' });
  },
  masterGain(gain) {
    const { masterVolumeDb: _legacy, ...rest } = store.read<PluginSettings>('master', 'backendMain') ?? {};
    writePluginSettings('master', { ...rest, gain }, { section: 'backendMain' });
  },
});

export function flushPluginSettings(pluginId: string): void {
  store.flush(pluginId);
}

/**
 * H4: Zieh-Geste im Plugin-Fenster. Beginn meldet dem Server „ab jetzt ein
 * Schritt“; beim Loslassen wird zuerst der zurückgehaltene letzte Stand
 * gesendet (gleiche Socket-Reihenfolge) und dann das Ende gemeldet – so landet
 * auch der letzte Wert im selben Undo-Schritt. Nur Halter/Delegation.
 */
export function beginPluginGesture(pluginId: string): void {
  if (!holderCheck(pluginId)) return;
  store.flush(pluginId);
  webRTCManager.sendPluginUndoGesture(pluginId, 'begin');
}

export function endPluginGesture(pluginId: string): void {
  store.flush(pluginId);
  webRTCManager.sendPluginUndoGesture(pluginId, 'end');
}

/** Plugins mit bekanntem Session-Stand (Automations-Wiedergabe). */
export function knownPluginSettingsIds(): string[] {
  return store.ids();
}

/**
 * Automations-Wiedergabe: Stand lokal übernehmen (Halter-Terminal sieht/hört den
 * Wert sofort) und zum Senden vormerken; nur Halter/Delegation (Store prüft).
 */
export function applyAutomationSettings(pluginId: string, settings: object, automated?: Record<string, number>): void {
  if (!holderCheck(pluginId)) return;
  store.write(pluginId, settings as PluginSettings, undefined, automated ? { automated } : undefined);
  // `local`: bereits mit 50 Hz geglättet – Empfänger-Rampe nicht nötig.
  notifyPlugin(pluginId, { local: true });
}

/** Hält dieser Nutzer das Plugin gerade (zentraler Lock)? */
export function isPluginSettingsHolder(pluginId: string): boolean {
  return holderCheck(pluginId);
}

/**
 * STORE-P1-001: aktueller Session-Stand als Preset-Datei (Inhalt). Gelesen wird
 * nur der Speicher – geschrieben wird hier nichts. `null` = noch kein Stand.
 */
export function exportPluginPreset(pluginId: string, name?: string): { fileName: string; text: string } | null {
  const settings = store.read<PluginSettings>(pluginId);
  if (!settings) return null;
  const now = new Date();
  return {
    fileName: pluginPresetFileName(pluginId, now),
    text: serializePluginPresetFile(buildPluginPresetFile(pluginId, settings, { name, now })),
  };
}

/**
 * STORE-P1-001: Preset-Datei importieren – nur mit Plugin-Lock, über denselben
 * Pfad wie jede Änderung des Halters, danach sofort an die Session.
 */
export function importPluginPreset(pluginId: string, text: string): PresetParseResult {
  return importPluginPresetText(text, pluginId, {
    isHolder: (id) => holderCheck(id),
    write: (id, settings) => writePluginSettings(id, settings),
    flush: (id) => store.flush(id),
    read: (id) => store.read<PluginSettings>(id),
  });
}
