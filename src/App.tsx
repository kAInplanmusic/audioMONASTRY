import { useBackendMainAdapters } from './hooks/useBackendMainAdapters';
import { useSyntiSession } from './hooks/useSyntiSession';
import { LegalLinks } from './components/LegalLinks';
import { CapabilityNotice } from './components/CapabilityNotice';
import { useMonitorDeskMaster, useMonitorMasterLimiter, useMonitorSendEffect, useMonitorSourceDsp, useMonitorSpatialReturn } from './hooks/useMonitorSendEffect';
import { HeadphoneDeviceControl } from './components/am/HeadphoneDeviceControl';
import { claimPluginMode } from './utils/claimPluginMode';
import { usePluginMix } from './hooks/usePluginMix';
import { ownActiveMonitorTracks } from './core/audio/userMonitorPolicy';
import { usePrivateMonitor } from './hooks/usePrivateMonitor';
import {  Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore  } from 'react';
import { getPluginRegistry, discoverPlugins } from './plugins/registry';
import { audioEngine } from './utils/audioEngine';
import {SpatialAutoMonitor} from './components/am/SpatialAutoMonitor';
import {BinauralMonitorControl} from './components/am/BinauralMonitorControl';
import {getSpatialMonitorSnapshot,subscribeSpatialMonitor,getSpatialRoomSnapshot,subscribeSpatialRoom} from './audio/spatial/spatialMonitorState';
import {shouldRunSpatialBinaural} from './audio/spatial/shouldRunSpatialBinaural';
import { masterClock } from './core/clock/MonastryMasterClock';
import { startCaptureRelayBridge } from './utils/captureRelayBridge';
import { usePluginManager } from './context/PluginManagerContext';
import { useBackendMainMonitor, shouldUseBackendMainMonitor } from './hooks/useBackendMainMonitor';
import { usePluginTakeover } from './hooks/usePluginTakeover';
import { TakeoverHost } from './components/TakeoverHost';
import { useModuleState } from './context/ModuleStateContext';
import { useSessionAutosave, describeAutosaveSync } from './hooks/useSessionAutosave';
import { BackendMainProcessorControls } from './components/BackendMainProcessorControls';
import { isMainProcessor } from './core/audio/backendMainProcessorSettings';
import { RackRow } from './components/RackRow';
import { HolderTag, headerIconStatus } from './components/HeaderPluginIcon';
import { hasAiMode } from './core/session/pluginDelegation';
import { VISUALS_SWITCH_KEY as VISUALS_KEY } from './core/visual/visualsSwitch';
import { AiSwitch } from './components/AiSwitch';
import { FleetPower } from './components/FleetPower';
import { nextModeStep, pluginModeOf, pluginOwnerOf, pluginPanelOpen, pluginSummary, type PluginMode } from './core/session/pluginMode';
import { isPluginSynced, isSyncPlugin, pluginSyncVersion, setPluginSync, subscribePluginSync } from './core/session/pluginSync';
import { TECHNO_PRESETS } from './presets';
import { SafeModuleBoundary } from './components/SafeModuleBoundary';
// UI-2026-11-06-001: Modul-Chunks mit Retry/Backoff laden (kurzer Netz-Aussetzer
// darf nicht sofort in der Fehlerbox landen) und RETRY wirksam machen.
import { lazyWithRetry } from './utils/lazyChunk';
import { FEATURE_FLAGS } from './config/featureFlags';
import { APP_VERSION } from './config/appVersion';
const VoiceGenTerminal = lazyWithRetry(() => import('./components/VoiceGenTerminal'), (m) => m.VoiceGenTerminal, { name: 'VoiceGenTerminal' });
const VoiceMonkPanel = lazyWithRetry(() => import('./components/VoiceMonkPanel'), (m) => m.VoiceMonkPanel, { name: 'VoiceMonkPanel' });
const VisualMonkOverlay = lazyWithRetry(() => import('./components/visual/VisualMonkOverlay'), (m) => m.VisualMonkOverlay, { name: 'VisualMonkOverlay' });
import { AudioActionMenuHost } from './components/AudioActionMenuHost';
import { MasterRack } from './components/master/MasterRack';
import { useAudio } from './context/AudioContext';
import { useSamples } from './context/SampleContext';
import { SettingsDialog } from './components/SettingsDialog';
import { OutputsPanel } from './components/OutputsPanel';
import { Gauge } from 'lucide-react';
import { BIG_VIEW_PLUGINS, setOwnBigViews } from './hooks/useBigView';
import { useDeviceLayout, requestAppFullscreen, exitAppFullscreen, dismissInstallHint, setNativeViewport } from './hooks/useDeviceLayout';
import { flushPluginSettings, isPluginSettingsHolder, readPluginSettings, writePluginSettings } from './utils/pluginSettings';
import { subscribePluginSettings } from './utils/pluginSettingsEvents';
import { parseSharedClock, SHARED_CLOCK_SECTION } from './core/audio/live/sharedTransportClock';
import { mainClickAlign, resolveMainListenPath } from './core/audio/live/followClickAlign';
import { Logo } from './components/Logo';
import { AM_ICON, AM_MODULES, AM_PATH, AmDefs, AmSvg } from './components/am/amUi';
import { StudioMastergraph } from './components/am/StudioMastergraph';
import { personColor, personLabel, setSessionPeople, useSessionPeople } from './core/session/sessionPeople';
import { ConnectionBanner } from './components/ConnectionBanner';
import { AiMonkDock } from './components/AiMonkDock';
import { MoaAssistant } from './components/MoaAssistant';
import { Scratchpad } from './components/Scratchpad';
import { SessionScratchpadPanel } from './components/SessionScratchpadPanel';
import { getPluginRoute, routeModuleState } from './core/pluginAudioRouter';
import { applyWatchdogEvent, watchdogChannelOf, watchdogPluginNotice, type WatchdogStateMap } from './core/audio/live/watchdogNotice';
import { controlBus } from './core/events/ControlBus';
import { buildSessionSnapshot, createScratchpadSnapshot, type SessionScratchpadItem } from './core/session/sessionScratchpad';
const PerformanceMonitorTerminal = lazyWithRetry(() => import('./components/PerformanceMonitorTerminal'), (m) => m.PerformanceMonitorTerminal, { name: 'PerformanceMonitorTerminal' });
const DrumMachineTerminal = lazyWithRetry(() => import('./components/DrumMachineTerminal'), (m) => m.DrumMachineTerminal, { name: 'DrumMachineTerminal' });
const EffectRack = lazyWithRetry(() => import('./components/am/EffectRack'), (m) => m.EffectRack, { name: 'EffectRack' });
const EqRack = lazyWithRetry(() => import('./components/am/EqRack'), (m) => m.EqRack, { name: 'EqRack' });
const DspRack = lazyWithRetry(() => import('./components/am/DspRack'), (m) => m.DspRack, { name: 'DspRack' });
const SpatialRack = lazyWithRetry(() => import('./components/am/SpatialRack'), (m) => m.SpatialRack, { name: 'SpatialRack' });
import { webRTCManager } from './utils/WebRTCManager';
import { storageGetJson, storageSetJson } from './utils/storage';
import { MetronomeControl } from './components/am/MetronomeControl';
import { useShortcuts, ShortcutOverlay, ShortcutNotice } from './hooks/useShortcuts';
import { useControlMappings } from './hooks/useMappingApply';

// Rack-Reihenfolge (ARCH-PLUGIN-001, 16 echte MONKs):
//   DJ:        mixer(1) · drop(2) · song(3) · effect(4)
//   PRODUCING: syntisampler(5) · drumsampler(6) · instru(7) · biblio(8)
//   AI:        voice(9) · sound(10) · stem(11) · spatial(12)
//   MASTERING: eq(13) · dsp(14) · master(15) · record(16)
// System-Module (fix, alle 4 User):
//   oben  = mastergraphMONK · nach recordMONK = aiMONK · ganz unten = perforMONK
// MIDI/Controller ist KEIN Plugin (Settings → MIDI / Controllers).
const RACK_ORDER = [
  'mixer', 'drop', 'song', 'effect',
  'syntisampler', 'drumsampler', 'instru', 'biblio',
  'voice', 'sound', 'stem', 'spatial',
  'eq', 'dsp', 'master', 'record',
];

// Header-Navigation: 16 Plugin-Icons in ZWEI Reihen à 8. System-Module
// (aiMONK/perforMONK) haben kein Header-Icon; mastergraphMONK ist die
// feste Kopfzeile oberhalb der Toolbar.

const MON_USERS = ['MON1', 'MON2', 'MON3', 'MON4'] as const;
type MonUser = (typeof MON_USERS)[number];
type MonMix = 'MIX' | 'PLUGIN_ONLY';



export default function App() {
  // UI-2026-11-06-001: KEINE Fehlergrenze um die komplette App mehr. Sie lag
  // hier um `<AppComponent />` und riss bei einem gescheiterten Chunk-Import
  // (belegt: perforMONKs PerformanceMonitorTerminal) die gesamte Studio-Shell
  // weg - in #root blieb nur "Modul-Fehler ... RETRY" (55 Zeichen).
  // Die Grenzen sitzen jetzt dort, wo Module gerendert werden (Rack-Streifen,
  // perforMONK, Visual-Overlay); ein echter Shell-Crash bleibt Aufgabe der
  // globalen Grenze in main.tsx.
  return <AppComponent />;
}

function AppComponent() {
  const { startAudio } = useAudio();
  const shortcuts = useShortcuts();
  useControlMappings();
  const spatialMonitorPositions=useSyncExternalStore(subscribeSpatialMonitor,getSpatialMonitorSnapshot);
  const spatialRoom=useSyncExternalStore(subscribeSpatialRoom,getSpatialRoomSnapshot);
  const { moduleStates, setModuleState } = useModuleState();
  // Session-replicated module state is the authoritative bypass gate. Merely
  // enabling a spatial object in the rack must not activate binaural monitoring.
  const spatialMonitorActive=shouldRunSpatialBinaural(moduleStates.spatial,spatialMonitorPositions);
  const { requestLock, releaseLock, pluginLocks, transferLock } = usePluginManager();
  const people = useSessionPeople();
  // Eigene Kennung sofort eintragen (vor dem ersten Session-Update).
  useEffect(() => { setSessionPeople(webRTCManager.userId, []); }, []);

  // TODO 3.5: Main-Pegel (Pult-Master, masterMONK-Gain) kommt nur aus dem Session-Stand
  // (useMonitorDeskMaster / useMonitorMasterLimiter); keine lokale Main-Out-Sonderwirkung.
  const { pendingSample, setPendingSample } = useSamples();

  // Der gemeinsame Transport: auch wer nur ein Plugin hält, spielt dessen Muster dazu mit.
  const isPlaying = useSyncExternalStore(audioEngine.onTransportChange, audioEngine.isTransportRunning);
  const [bpm, setBpm] = useState(128);
  const [isStarted, setIsStarted] = useState(false);
  // Die Startseite ist am Handy in echter Größe lesbar; erst das Studio ist die verkleinerte Kopie.
  useEffect(() => { setNativeViewport('start', !isStarted); return () => setNativeViewport('start', false); }, [isStarted]);
  useBackendMainAdapters(isStarted, moduleStates, pluginLocks);
  useSyntiSession(isStarted, moduleStates.syntisampler, pluginLocks.syntisampler);
  useMonitorSendEffect(isStarted, moduleStates, pluginLocks);
  useMonitorMasterLimiter(isStarted, moduleStates, pluginLocks);
  useMonitorDeskMaster(isStarted, moduleStates, pluginLocks);
  useMonitorSpatialReturn(isStarted, moduleStates, pluginLocks);
  useMonitorSourceDsp(isStarted, moduleStates, pluginLocks);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scratchOpen, setScratchOpen] = useState(false);
  const [visualOpen, setVisualOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // Menü schließt bei einem Klick außerhalb.
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && !t.closest('.am-menuwrap') && !t.closest('[role="dialog"]')) setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [menuOpen]);
  // Main-Visual an/aus: ein Schalter für die ganze Session (Studio-Speicher am
  // Server). Schalten darf nur der Mixer-Halter; sein Gerät erzeugt den Stream.
  const [visualsOn, setVisualsOn] = useState(() => storageGetJson<boolean>(VISUALS_KEY) === true);
  useEffect(() => {
    const id = window.setInterval(() => setVisualsOn(storageGetJson<boolean>(VISUALS_KEY) === true), 1000);
    return () => window.clearInterval(id);
  }, []);
  const [monitorMix, setMonitorMix] = useState<MonMix>('MIX');
  const monitorUser: MonUser = MON_USERS[(people.people.find(person => person.me)?.no ?? 1) - 1];
  const [sessionMembers, setSessionMembers] = useState(0);
  /** COLLAB-P0-004 Teil 2: die Session-Nutzer, damit der Halter auswaehlen kann. */
  const [sessionPeers, setSessionPeers] = useState<{ socketId: string; userId: string }[]>([]);
  const [sessionFull, setSessionFull] = useState(false);
  const [offline, setOffline] = useState(false);
  useEffect(() => webRTCManager.onConnectionState((state) => setOffline(state !== 'online')), []);
  // Betreiberentscheidung 2026-09-17: Wenn beim Start eine Ansicht markiert ist,
  // dann das Mischpult (mixerMONK) - vorher 'instru'. Die Markierung sagt nur,
  // welche Ansicht gewaehlt ist; Module bleiben davon unberuehrt und starten OFF (P0-1).
  const [activeNav, setActiveNav] = useState<string>('mixer');
  // COLLAB-P1-004: aktive Plugin-Navigation der anderen Session-User (userId → pluginId).
  const [remoteNav, setRemoteNav] = useState<Record<string, { pluginId: string; ts: number }>>({});
  // Formate (Betreiber 2026-10-06): Handy quer · Handy hochkant (vereinfacht) ·
  // Pad quer · PC/Laptop – automatisch aus Gerät, Ausrichtung und Auflösung.
  const deviceLayout = useDeviceLayout();
  // Session-Ausgänge: dieser Nutzer meldet Format und Auflösung, in der er die
  // UI bekommt – jeder der 1–4 Nutzer hat seine eigene (Ausgänge-Panel).
  useEffect(() => {
    webRTCManager.sendEndpointReport({
      layout: deviceLayout.layout,
      // Echter Bildschirm (nicht die gezeichnete Referenzbreite der Kopie).
      width: deviceLayout.resolution.screenWidth,
      height: deviceLayout.resolution.screenHeight,
      devicePixelRatio: deviceLayout.resolution.dpr,
    });
  }, [deviceLayout.layout, deviceLayout.resolution.screenWidth, deviceLayout.resolution.screenHeight, deviceLayout.resolution.dpr]);


  // PERSIST-P1-002: lokaler Autosave (IndexedDB-Fallback) + flush bei pagehide
  // + best-effort Remote-Sync. Der Payload wird bei jeder relevanten
  // Zustandsänderung debounced gespeichert.
  const sessionAutosave = useSessionAutosave();
  useEffect(() => {
    try {
      sessionAutosave.schedule({
        moduleStates,
        bpm,
        isPlaying,
        graph: audioEngine.exportGraphState(),
      });
    } catch {
      // Audio-Graph noch nicht initialisiert – dann nur die UI-Wahrheit sichern.
      sessionAutosave.schedule({ moduleStates, bpm, isPlaying });
    }
  }, [moduleStates, bpm, isPlaying, sessionAutosave]);

  // UI2-P0-002: Hinweiszeile fuer abgelehnte Moduswechsel (fremdes Plugin, Mixer).
  const [modeNotice, setModeNotice] = useState('');
  useEffect(() => webRTCManager.onSessionFeedback(setModeNotice), []);
  // TODO K1: Worklet-Watchdog → Meldung mit Plugin-Namen an alle, Zustand je
  // Kanal (sitzungsweit sichtbar), Reset nur durch Halter/Delegation.
  const [watchdogState, setWatchdogState] = useState<WatchdogStateMap>({});
  useEffect(() => {
    const offTrip = audioEngine.onV2WatchdogTrip(({ channel, reason }) => {
      setModeNotice(watchdogPluginNotice(channel, reason));
      setWatchdogState((s) => applyWatchdogEvent(s, 'trip', { channel, reason, senderUserId: webRTCManager.userId }));
      webRTCManager.sendWorkletWatchdog({ channel, reason });
    });
    const offNotice = webRTCManager.onWorkletWatchdog((msg) => {
      const m = msg as { channel?: unknown; reason?: unknown; senderUserId?: unknown } | null;
      if (!m || typeof m.channel !== 'string' || (m.reason !== 'nan' && m.reason !== 'clip')) return;
      setWatchdogState((s) => applyWatchdogEvent(s, 'trip', msg));
      if (m.senderUserId === webRTCManager.userId) return;
      setModeNotice(watchdogPluginNotice(m.channel, m.reason));
    });
    const offReset = webRTCManager.onWorkletWatchdogReset((msg) => {
      setWatchdogState((s) => applyWatchdogEvent(s, 'reset', msg));
    });
    return () => { offTrip(); offNotice(); offReset(); };
  }, []);
  useEffect(() => {
    const openSettings = () => setSettingsOpen(true);
    const unlearn = controlBus.on('monk:midi-learn', openSettings);
    const unmapping = controlBus.on('monk:midi-mapping', openSettings);
    const unroute = controlBus.on<{ pluginId?: unknown }>('monk:plugin-route', ({ pluginId } = {}) => {
      if (typeof pluginId !== 'string') return;
      const route = getPluginRoute(pluginId);
      if (!route) return;
      setModeNotice(route.channels.length
        ? `${route.id}: ${route.channels.join(', ')}`
        : `${route.id} hat keinen eigenen Quellenkanal.`);
    });
    return () => { unlearn(); unmapping(); unroute(); };
  }, []);
  useEffect(() => {
    if (!modeNotice) return;
    const t = window.setTimeout(() => setModeNotice(''), 6000);
    return () => window.clearTimeout(t);
  }, [modeNotice]);

  const delegations = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  // Explicit AUS / AN / KI; acquiring authority is separate from the visible mode.
  const [modeClaims] = useState(() => new Map<string, { promise: Promise<void>; abort: AbortController }>());
  const [modeIntents] = useState(() => new Map<string, number>());
  useEffect(() => () => { modeClaims.forEach(claim => claim.abort.abort()); modeClaims.clear(); }, [modeClaims]);
  const selectMode = useCallback(async (id: string, target: PluginMode) => {
    const me = webRTCManager.userId;
    const owner = pluginOwnerOf(pluginLocks[id]);
    if (id === 'mixer') { setModeNotice('mixerMONK kann nicht ausgeschaltet werden. Nur der aktuelle Halter kann ihn übergeben.'); return; }
    if (owner && owner !== me) { const who = personLabel(owner, people); setModeNotice(`${plugin?.name ?? id} ist von ${who} belegt. Übernahme nur nach Freigabe.`); return; }
    const intent = (modeIntents.get(id) ?? 0) + 1; modeIntents.set(id, intent);
    let claim = modeClaims.get(id);
    if (!owner && target === 'OFF' && (!moduleStates[id] || moduleStates[id] === 'OFF') && !claim) return;
    if (!owner || claim) {
      if (!claim) {
        const abort = new AbortController();
        claim = { abort, promise: claimPluginMode({ pluginId: id, actorId: me, signal: abort.signal,
          request: () => requestLock(id, me), onLock: cb => webRTCManager.onPluginLock(cb),
          onDenied: cb => webRTCManager.onPluginLockDenied(cb) }) };
        modeClaims.set(id, claim);
      }
      try { await claim.promise; }
      catch (error) {
        if (!claim.abort.signal.aborted && modeIntents.get(id) === intent) {
          // Do not leave an unconfirmed optimistic lock behind after a timeout.
          // releaseLock itself refuses to release a server-attested foreign lock.
          releaseLock(id, me);
          webRTCManager.requestSessionResync();
          setModeNotice(`Mode-Wechsel für ${id} abgelehnt oder Zeitüberschreitung: ${(error as Error).message || 'keine Antwort vom Server'}`);
        }
        return;
      } finally { if (modeClaims.get(id) === claim) modeClaims.delete(id); }
      if (claim.abort.signal.aborted || modeIntents.get(id) !== intent) return;
    }
    if (target === 'OFF') {
      flushPluginSettings(id); setModuleState(id, 'OFF'); releaseLock(id, me);
    } else if (target === 'AI') {
      flushPluginSettings(id);
      try { await webRTCManager.startPluginDelegation(id); }
      catch (error) { setModeNotice((error as Error).message); }
    } else setModuleState(id, 'PRO');
  }, [pluginLocks, moduleStates, requestLock, releaseLock, setModuleState, modeClaims, modeIntents]);
  const cycleMode = useCallback((id: string) => {
    const mode = pluginModeOf(id, moduleStates[id], pluginLocks[id]);
    void selectMode(id, mode === 'OFF' ? 'ON' : mode === 'ON' && hasAiMode(id) ? 'AI' : 'OFF');
  }, [moduleStates, pluginLocks, selectMode]);

  // Großansicht: nur Plugins, die man selbst hält und deren Bedienfläche offen ist.
  useEffect(() => {
    const me = webRTCManager.userId;
    setOwnBigViews(BIG_VIEW_PLUGINS.filter((id) => pluginPanelOpen(id, pluginModeOf(id, moduleStates[id], pluginLocks[id]), pluginOwnerOf(pluginLocks[id]), me)));
  }, [moduleStates, pluginLocks]);

  // UI2-P0-003: SYNC-Zustand (Standard an) fuer spielende Plugins.
  useSyncExternalStore(subscribePluginSync, pluginSyncVersion, pluginSyncVersion);

  // Header-Auswahl: springt zum Modul (Spec: „Tippen springt zum Modul“) und
  // meldet die Ansicht an die Session. Der Modus aendert sich nur ueber den
  // Modus-Button am Plugin.
  const handleNavSelect = useCallback((navId: string) => {
    setActiveNav(navId);
    // COLLAB-P1-004: aktive Navigation an die Session melden (Server-Relay).
    webRTCManager.sendSessionNav(navId);
    document.getElementById(`rack-${navId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // COLLAB-P1-004: Navigation der anderen User empfangen und anzeigen.
  useEffect(() => {
    return webRTCManager.addSessionNavListener((msg: any) => {
      const senderUserId = String(msg?.senderUserId ?? '');
      const pluginId = String(msg?.pluginId ?? '');
      if (!senderUserId || !pluginId) return;
      setRemoteNav((prev) => ({ ...prev, [senderUserId]: { pluginId, ts: Number(msg?.ts) || Date.now() } }));
    });
  }, []);

  // MAIN-Berechtigung (revidiert): NUR der Halter (Lock-Owner) des mixerMONK-
  // Plugins ist der DJ und darf den Main-Sound steuern (Play/Stop/BPM/Fades).
  // Kein Admin, kein Superuser, kein Fallback.
  // UI2-P0-001: mixerMONK ist immer ON; Halter = Lock-Owner (vom Server vergeben).
  const mainHolder = (moduleStates['mixer'] || 'OFF') !== 'OFF'
    && Boolean(pluginLocks['mixer']?.active)
    && pluginLocks['mixer']?.lockedBy === webRTCManager.userId;
  // Wer ein Plugin hält, hört es immer (Betreiber 2026-12-30) – mit und ohne Mixer, übernommen
  // oder nicht. Nur eigene, eingeschaltete Quellen; nie ein fremdes Plugin.
  const ownTracks = useMemo(() => ownActiveMonitorTracks(webRTCManager.userId, moduleStates, pluginLocks,
    id => Boolean(delegations[id] && webRTCManager.delegationProof(id))), [moduleStates, pluginLocks, delegations]);
  const ownOutsideMain = usePluginMix(ownTracks, mainHolder);
  useEffect(() => {
    audioEngine.setMainHolderActive(mainHolder);
    // Der DJ hört den Main; was darin schon läuft, käme über den Vorhör-Weg doppelt.
    if (mainHolder) audioEngine.setMonitorSource('MIX', monitorUser, ownOutsideMain);
    else audioEngine.setMonitorSource(monitorMix === 'MIX' ? 'MIX' : 'PLUGIN', monitorUser, ownTracks);
  }, [mainHolder, monitorMix, monitorUser, ownTracks, ownOutsideMain]);
  const toggleVisuals = () => {
    // Nach Neuladen oder Mixer-Übergabe ist die Show gemerkt an, das Fenster hier aber zu: dann öffnen statt ausschalten.
    const next = !visualsOn || !visualOpen;
    storageSetJson(VISUALS_KEY, next);
    setVisualsOn(next);
    setVisualOpen(next);
  };
  useEffect(() => {
    audioEngine.setMainHolderActive(mainHolder);
  }, [mainHolder]);

  // Eine feste Session pro App-Sitzung: Full-Mesh-Peers live im Header anzeigen.
  // P4-1/P4-2: Host sendet Master-Stream an Peers/SFU; Gäste spielen Main ab.
  // P0-1 Login-Regel: ALLE Plugins starten geschlossen – auch mixerMONK
  // (Mixer-Sonderfall entfernt). Nur mastergraph (oben) und aiMONK (unten)
  // sind als feste Sektionen für alle 4 User immer sichtbar.
  const privateMonitorStatus = usePrivateMonitor({ userId: webRTCManager.userId,
    ownerId: webRTCManager.mainOutOwnerId, memberIds: sessionPeers.map(peer => peer.userId),
  });
  // R16 §P2: "Main" monitoring means the finished backend Main (mastering included).
  // Only the masterMONK holder is wired here; the mixerMONK holder already hears the
  // local Main tap and would otherwise play the signal twice. Everyone else keeps
  // the local path and never gets a silent substitute.
  // R17: DJ-Override state (server owns the lock and the five-second deadline).
  const takeover = usePluginTakeover({ userId: webRTCManager.userId });
  const masterHolderId = pluginLocks['master']?.active ? (pluginLocks['master']?.lockedBy ?? '') : '';
  const backendMonitor = useBackendMainMonitor(shouldUseBackendMainMonitor({
    userId: webRTCManager.userId,
    mixerHolder: webRTCManager.mainOutOwnerId,
    masterHolder: masterHolderId,
    // Der fertige Main enthält auch eigene Plugins, nur später: wer selbst eine Quelle hält, hört ihn nicht.
    routing: mainHolder ? 'cue' : monitorMix === 'MIX' && ownTracks.length === 0 ? 'main' : 'plugins',
  }));
  // TODO I1: Klick-Angleich nur aus dem tatsächlich gehörten Main-Pfad.
  useEffect(() => {
    mainClickAlign.setPath(resolveMainListenPath({
      backendPlaying: backendMonitor.status === 'playing',
      privateMonitorReceiving: privateMonitorStatus === 'receiving',
      mainAudible: monitorMix !== 'PLUGIN_ONLY',
    }));
  }, [backendMonitor.status, privateMonitorStatus, monitorMix]);

  /**
   * Clock-Sync (Live-Befund 2026-09-19): die NTP-artige Messung existierte,
   * wurde aber NIE ausgeloest - niemand sendete einen Ping, der Offset blieb 0.
   * Jetzt pingt jeder Client alle 15 s; der Server spiegelt t1/t2 zurueck, die
   * Auswertung (Standardformel) macht die Master-Clock. Ergebnis ist in der
   * DSP-Konsole sichtbar (CLOCK RTT / DRIFT / MESSUNGEN).
   */
  /**
   * TODO 2.6 I1/I2: gemeinsame Transport-Phase. Der mixerMONK-Halter schreibt
   * den Anker in den Session-Plugin-Stand (`mixer`/`clock`, Server verwirft
   * fremde Schreibversuche); alle anderen folgen lesend (Metronom/Count-in).
   * Nachführung jede Sekunde nur gegen Uhrendrift (Worklet korrigiert > 2 ms).
   */
  useEffect(() => {
    audioEngine.setSharedClockBridge({
      publish: (state) => { writePluginSettings('mixer', { ...state }, { section: SHARED_CLOCK_SECTION }); flushPluginSettings('mixer'); },
      serverOffsetMs: () => masterClock.getServerOffsetMs(),
    });
    const follow = () => audioEngine.followSharedClock(parseSharedClock(readPluginSettings('mixer', { section: SHARED_CLOCK_SECTION })));
    const off = subscribePluginSettings('mixer', follow);
    const tick = window.setInterval(follow, 1000);
    follow();
    return () => { off(); window.clearInterval(tick); audioEngine.setSharedClockBridge(null); };
  }, []);

  useEffect(() => {
    const off = webRTCManager.addClockPongListener((data) => {
      const d = (data ?? {}) as { t0?: number; t1?: number; t2?: number };
      masterClock.applyServerClock({ t0: d.t0, t1: d.t1, t2: d.t2, t3: performance.now() });
    });
    const tick = window.setInterval(() => {
      webRTCManager.sendClockPing();
    }, 15_000);
    webRTCManager.sendClockPing();
    return () => {
      off();
      window.clearInterval(tick);
    };
  }, []);

  // IDEA-2026-10-07-A-F1: Capture für mehrere Nutzer – Eingaben der Plugin-Halter
  // an den Capture-Halter (Serverzeit + Hör-Versatz), Vorschlag für alle gespiegelt.
  useEffect(() => startCaptureRelayBridge(), []);

  // Membership remains browser-side; Main audio is produced by the backend.
  useEffect(() => {
    webRTCManager.onSessionUpdate = info => {
      setSessionMembers(info.members.length);
      setSessionPeers(info.members.map(m => ({socketId:m.socketId,userId:m.userId})));
      setSessionPeople(webRTCManager.userId, info.members.map(m => m.userId), info.slots, info.names);
      setSessionFull(info.full);
    };
    return () => { webRTCManager.onSessionUpdate = () => {}; };
  }, []);

  // Keyboard-Transport: Leertaste = Play/Stop. Bewusst NICHT in Eingabefeldern
  // (Input/Textarea/Select/ContentEditable), damit Tippen nicht unterbrochen wird.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // P1-6: Ctrl/Cmd+1..9 = Plugin-Toggle (kein Konflikt mit Eingabefeldern).
      if ((e.ctrlKey || e.metaKey) && !e.repeat) {
        const n = Number.parseInt(e.key, 10);
        if (Number.isFinite(n) && n >= 1 && n <= 9) {
          e.preventDefault();
          const plugins = getPluginRegistry();
          const target = plugins[n];
          if (target) {
            // UI2-P0-002: Hotkey = Modus-Button des Plugins (OFF → ON → AI → OFF).
            const lock = pluginLocks[target.id];
            const step = nextModeStep(
              target.id,
              pluginModeOf(target.id, moduleStates[target.id], lock),
              pluginOwnerOf(lock),
              webRTCManager.userId,
            );
            cycleMode(target.id);
            if (step.kind === 'denied') return;
            const turningOn = step.kind !== 'release';
            // Konsistenz zum Nav-Icon (handleNavSelect): mit dem Modul auch die
            // ANSICHT markieren bzw. loesen und an die Session melden. Ohne das
            // bleibt nach dem Hotkey ein unmarkiertes Nav-Icon stehen (im Test
            // als fehlendes aria-current sichtbar).
            setActiveNav(turningOn ? target.id : '');
            if (turningOn) webRTCManager.sendSessionNav(target.id);
            document.getElementById(`rack-${target.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        }
        return;
      }
      if (e.code !== 'Space' || e.repeat) return;
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName ?? '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t?.isContentEditable) return;
      // P0-1 (revidiert): NUR der mixerMONK-Halter (DJ) darf Play/Stop.
      if (!mainHolder) return;
      e.preventDefault();
      if (isPlaying) {
        audioEngine.stop();
      } else {
        void audioEngine.play();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isPlaying, mainHolder, moduleStates, pluginLocks, cycleMode]);

  // P0: Dropout-/Underrun-Telemetrie aus dem Audio-Thread an /api/telemetry.
  useEffect(() => {
    audioEngine.onDropout = (count) => {
      try {
        fetch('/api/telemetry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ events: [{ type: 'dropout', source: 'audio-thread', message: 'Audio-Dropout erkannt', context: { count }, ts: Date.now() }] }),
          keepalive: true,
        }).catch(() => { /* offline */ });
      } catch { /* noop */ }
    };
    return () => { audioEngine.onDropout = null; };
  }, []);

  // P1: End-to-End-Latenz persistieren (alle 30 s an /api/telemetry).
  useEffect(() => {
    const sendLatency = () => {
      try {
        const health = audioEngine.getAudioHealth();
        fetch('/api/telemetry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            events: [{
              type: 'latency',
              source: 'telemetry',
              message: 'Latenz-Snapshot',
              context: {
                baseLatencyMs: Math.round(health.baseLatencyMs * 10) / 10,
                sampleRate: health.sampleRate,
                rttMs: Math.round(webRTCManager.lastRttMs * 10) / 10,
                dropouts: audioEngine.dropoutCount,
              },
              ts: Date.now(),
            }],
          }),
          keepalive: true,
        }).catch(() => { /* offline */ });
      } catch { /* noop */ }
    };
    const interval = setInterval(sendLatency, 30_000);
    return () => clearInterval(interval);
  }, []);

  // P1-4: Session-Zwischenspeicher – Snapshot aus aktuellem Zustand bauen bzw. anwenden.
  const handleSaveScratchSnapshot = useCallback((name: string) => {
    let extra: Partial<SessionScratchpadItem['snapshot']> = {};
    try {
      const graph = audioEngine.exportGraphState();
      extra = { patterns: graph.patterns ?? {}, mixer: {}, routing: {} };
    } catch { /* Audio noch nicht initialisiert – leerer Snapshot-Zusatz */ }
    return createScratchpadSnapshot(name, moduleStates, bpm, isPlaying, extra);
  }, [moduleStates, bpm, isPlaying]);

  const handleLoadScratchSnapshot = useCallback((item: SessionScratchpadItem) => {
    const snap = item.snapshot;
    if (Number.isFinite(snap.bpm)) {
      try { audioEngine.setBpm(snap.bpm); } catch { /* noop */ }
      setBpm(snap.bpm);
    }
    Object.entries(snap.moduleStates ?? {}).forEach(([id, s]) => {
      // Nur selbst gehaltene Plugins; KI braucht eine eigene Freigabe und kommt nie aus einem Snapshot.
      if ((s === 'OFF' || s === 'PRO') && isPluginSettingsHolder(id)) setModuleState(id, s);
    });
  }, [setModuleState]);

  /**
   * Startet einen Initialisierungsschritt mit Zeitgrenze.
   *
   * Befund 2026-09-17 (CI-P1-002): `startAudio()` kann HÄNGEN, ohne abzulehnen -
   * dann lief `await startAudio()` nie weiter, `setIsStarted(true)` wurde nie
   * erreicht und das Studio blieb dauerhaft auf dem Start-Screen stehen. Genau das
   * schließt der Kommentar unten aus („darf NICHT auf dem Start-Screen hängen
   * bleiben"). Ein abgelehnter Schritt war schon vorher abgesichert; jetzt auch der
   * nicht endende: nach `timeoutMs` läuft der Start weiter und der Schritt darf im
   * Hintergrund fertig werden.
   */
  const startStepWithTimeout = async <T,>(step: Promise<T>, label: string, timeoutMs: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(`[startApp] ${label} ohne Rückmeldung nach ${timeoutMs} ms – App startet trotzdem`);
        resolve();
      }, timeoutMs);
    });
    try {
      await Promise.race([step.then(() => undefined).catch((e) => {
        console.error(`[startApp] ${label} fehlgeschlagen (App startet trotzdem):`, e);
      }), guard]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const startApp = async () => {
      // UX-Debug: markiert den Start-Ablauf sichtbar in der Konsole.
      console.log('[startApp] Aktion ausgelöst – Audio-Init beginnt');
      // UX-Fix: Jeder Initialisierungsschritt wird einzeln abgefangen. Wenn das
      // Backend (WebRTC-Signaling) oder einzelne Worklets nicht verfügbar sind,
      // darf die App NICHT auf dem Start-Screen hängen bleiben – sie startet
      // trotzdem und protokolliert den Fehler konsolen-seitig.
      // 10 s: liegt bewusst UNTER den Wartezeiten der E2E-Specs (15 s), damit die
      // Oberflaeche nie auf dem Start-Screen stehen bleibt. Der Audio-Aufbau laeuft
      // im Hintergrund weiter und wird von den Specs anschliessend abgewartet
      // (live gemessen: mit einer Grenze von 25 s blieb das Studio in den Tests
      // laenger haengen als deren Wartezeit - mit 12 s lief der Start weiter, bevor
      // der Audio-Kontext stand).
      await startStepWithTimeout(startAudio(), 'startAudio', 10_000);
      console.log('[startApp] startAudio done');
      // COLLAB-P0-004: Den Startzustand in den Audio-Router nachziehen.
      // mixerMONK startet aktiv, aber `routeModuleState` wird sonst NUR aus
      // `setModuleState` gerufen - beim Start gibt es diesen Aufruf nicht, die
      // Main-Einspeisung bliebe unkonfiguriert. Live sichtbar wurde das daran,
      // dass die Audio-Health-Anzeige kein RUNNING meldete, solange niemand den
      // (jetzt gesperrten) Mixer-Power-Button klicken konnte.
      for (const [mid, mstate] of Object.entries(moduleStates)) {
        if (mstate && mstate !== 'OFF') {
          try { routeModuleState(mid, mstate); } catch { /* Router noch nicht bereit */ }
        }
      }
      // Mikrofon für die WebRTC-Session erst NACH der User-Geste anfragen
      // (iOS-Safari verweigert getUserMedia ohne Geste). Fehler sind optional.
      // Geräte-Wahl aus den Audio-Settings (falls der Nutzer ein Interface
      // gewählt hat), sonst System-Default.
      let preferredInput = '';
      try {
        preferredInput = storageGetJson<{ inputDeviceId?: string }>('audiomonastry_audio_settings')?.inputDeviceId ?? '';
      } catch { /* Settings nicht lesbar – Default */ }
      webRTCManager.startLocalAudio(preferredInput || undefined).catch((e) => console.warn('[startApp] Mikrofon nicht verfügbar:', e));
      try {
        await discoverPlugins();
      } catch (e) {
        console.error('[startApp] discoverPlugins fehlgeschlagen (Fallback-Registry aktiv):', e);
      }
      console.log('[startApp] discoverPlugins done');
      // KEIN Autoplay: Es darf erst klingen, wenn im Plugin ein Ton gestartet
      // oder im Master-Player Play gedrückt wird.
      // Start-BPM aus dem Default-Preset in die AudioEngine übernehmen.
      try {
        const initialPreset = TECHNO_PRESETS[0];
        audioEngine.setBpm(initialPreset.bpm);
        setBpm(initialPreset.bpm);
      } catch (e) {
        console.warn('[startApp] Preset-Sync fehlgeschlagen:', (e as Error).message);
      }
      // IMMER in den App-Screen wechseln – Backend/Worklet-Defizite brechen die App nicht.
      console.log('[startApp] isStarted=true setzen');
      setIsStarted(true);
      // Formate: KEIN Orientierungs-Lock mehr – Handy hochkant hat eine eigene,
      // vereinfachte Ansicht. Vollbild fordert useDeviceLayout beim Tippen an
      // (Handy quer, Pad quer); der Klick auf „Studio betreten" zählt bereits.
  };

  /** Rendert den Terminal-Inhalt eines Rack-Streifens (Special-Cases wie bisher). */
  const renderRackContent = (plugin: any) => {
    if (plugin.id === 'voice') {
      return (
        <Suspense fallback={<div className="h-16 text-neutral-500 text-xs">Lade Voice-Modul…</div>}>
          <div className="flex flex-col gap-4">
            <VoiceGenTerminal enabled={FEATURE_FLAGS.VOICE_GENERATOR_ENABLED} />
            <VoiceMonkPanel userId="localUser" />
          </div>
        </Suspense>
      );
    }
    if (plugin.id === 'drumsampler') {
      return (
        <Suspense fallback={<div className="h-16 text-neutral-500 text-xs">Lade Drum-Sampler…</div>}>
          <DrumMachineTerminal isPlaying={isPlaying} bpm={bpm} />
        </Suspense>
      );
    }
    if (plugin.id === 'master') {
      return <MasterRack />;
    }
    if (plugin.id === 'effect') {
      return (
        <Suspense fallback={<div className="h-16 text-neutral-500 text-xs">Lade effectMONK…</div>}>
          <EffectRack />
        </Suspense>
      );
    }
    if (plugin.id === 'eq') {
      return (
        <Suspense fallback={<div className="h-16 text-neutral-500 text-xs">Lade eqMONK…</div>}>
          <EqRack />
        </Suspense>
      );
    }
    if (plugin.id === 'dsp') {
      return (
        <Suspense fallback={<div className="h-16 text-neutral-500 text-xs">Lade dspMONK…</div>}>
          <DspRack />
        </Suspense>
      );
    }
    if (plugin.id === 'spatial') {
      return (
        <Suspense fallback={<div className="h-16 text-neutral-500 text-xs">Lade spatialMONK…</div>}>
          <SpatialRack />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={<div className="h-16 text-neutral-500 text-xs">Lade Modul…</div>}>
        <plugin.component />
      </Suspense>
    );
  };

  if (!isStarted) {
      return (
          // QUAL-P2-011: main-Landmark. Lighthouse meldete "Document does not have a
          // main landmark" - Screenreader springen ueber Landmarks, ohne main gibt es
          // kein Sprungziel fuer den Hauptinhalt.
          <main className="min-h-screen relative flex flex-col items-center justify-center bg-black text-white overflow-hidden">
              <div className="absolute top-2 left-2 right-2 z-10"><CapabilityNotice /></div>
              {/* Ambient-Aura passend zur Logofarbe (Teal/Cyan) */}
              <div className="absolute inset-0 pointer-events-none opacity-40"
                   style={{ background: 'radial-gradient(520px 380px at 50% 42%, rgba(16,120,130,0.35) 0%, rgba(8,20,24,0.2) 45%, transparent 75%)' }} />
              <div className="absolute w-135 h-135 rounded-full blur-3xl opacity-25"
                   style={{ background: 'radial-gradient(circle, rgba(34,211,238,0.5), transparent 70%)' }} />

              <button type="button"
                onClick={startApp}
                // QUAL-P2-011: KEIN aria-label. Es lautete "audioMONASTRY starten",
                // der sichtbare Text ist aber "STUDIO BETRETEN" - Lighthouse hat den
                // Widerspruch gemeldet (label-content-name-mismatch). Ohne aria-label
                // ist der zugaengliche Name genau der sichtbare Text; das ist die
                // einfachste richtige Loesung.
                className="group relative flex flex-col items-center gap-6 outline-none focus-visible:ring-2 focus-visible:ring-cyan-300/70 rounded-2xl"
              >
                  {/* Logo mit sanftem Glow + Hover-Orbit */}
                  <div className="relative">
                    <div className="absolute inset-0 rounded-2xl blur-2xl bg-cyan-400/20 group-hover:bg-cyan-300/30 transition-colors duration-700 scale-110 group-hover:scale-125" />
                    <div className="relative ring-1 ring-cyan-400/20 rounded-2xl overflow-hidden">
                      <Logo size={96} glow rounded={false} className="group-hover:scale-[1.03] transition-transform duration-500" />
                    </div>
                    <span className="absolute -inset-3 rounded-2xl border border-cyan-400/0 group-hover:border-cyan-400/30 transition-all duration-500" />
                  </div>

                  <span className="text-[9px] font-mono tracking-[0.5em] text-neutral-500 uppercase">Audio Workstation</span>
                  <span className="text-4xl sm:text-5xl font-black tracking-tight text-transparent bg-clip-text bg-linear-to-r from-cyan-300 via-teal-200 to-fuchsia-400">
                    AUDIO MONASTRY
                  </span>
                  <span className="text-[9px] font-mono tracking-[0.35em] text-cyan-300/70 uppercase">V. {APP_VERSION} · HYPERDAW</span>
                  <span className="px-5 py-2.5 rounded-full border border-cyan-400/40 text-cyan-200 text-xs font-bold tracking-[0.3em] uppercase
                                 bg-cyan-500/8 hover:bg-cyan-500/18 hover:border-cyan-300/70 hover:shadow-[0_0_30px_-6px_var(--monk-glow-teal)]
                                 transition-all duration-300 active:scale-95">
                    ▶ Studio betreten
                  </span>
                  {/* PROD-P0-005: Rechtstexte sind Pflicht und muessen VOR dem
                      Studio-Betreten erreichbar sein - hier, auf der Startseite,
                      ohne Zugangstoken. Neuer Tab, damit die Startseite bleibt. */}
              </button>

              {/* QUAL-P2-011 (2026-09-24): Die Rechtslinks standen INNERHALB des
                  Start-Buttons. Ein Link in einem Button ist ungueltiges HTML und
                  gibt unvorhersehbares Verhalten - ein Klick konnte den Button
                  ausloesen statt den Link. Gefunden hat das Lighthouse
                  (target-size am Pfad button.group und label-content-name-mismatch),
                  eingebaut hatte es mein eigener Footer vom 2026-09-23.
                  Jetzt stehen sie daneben, mit genug Flaeche: die Pruefung
                  verlangt mindestens 24x24 px, vorher waren es 68,9x13,5 px. */}
              <div className="mt-4 flex items-center gap-1 text-[9px] font-mono tracking-[0.25em] uppercase">
                <LegalLinks
                  linkClassName="inline-flex items-center px-3 py-2 min-h-6 text-neutral-500 hover:text-cyan-300 transition-colors"
                  separatorClassName="text-neutral-700"
                />
              </div>
          </main>
      );
  }

  return (
    <>
      <div className="sr-only"><SpatialAutoMonitor active={spatialMonitorActive} positions={spatialMonitorPositions} room={spatialRoom}/></div>
    <div id="studio-main" tabIndex={-1} data-layout-label={deviceLayout.label} className="am min-h-screen pb-28"><div className="am-wrap" style={{ margin: '0 auto', padding: '8px 16px 40px', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <a href="#studio-main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:px-4 focus:py-2 focus:bg-cyan-500 focus:text-black focus:rounded focus:font-bold">Zum Studio-Inhalt springen</a>
      <AmDefs />
      <ConnectionBanner />
      <ShortcutOverlay open={shortcuts.helpOpen} onClose={shortcuts.closeHelp} />
      <ShortcutNotice notice={shortcuts.notice} />
      {/* Kopf + Mastergraph nach Entwurf (docs/design/audioMONASTRY-design.html) */}
      <div className="am-top">
        <header className="am-box am-head">
          <a
            href="#studio-main"
            onClick={(e) => { e.preventDefault(); setActiveNav(''); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
            className="am-brand"
            aria-label="audioMONASTRY Dashboard"
            style={{ textDecoration: 'none', color: 'inherit' }}
          >
            <Logo size={56} rounded={false} />
            <div>
              <b>audio<span>MONASTRY</span></b>
              <small>4-Person Studio · V. {APP_VERSION}</small>
            </div>
          </a>

          <nav className="am-ics" aria-label="Studio-Navigation">
            {AM_MODULES.map((m) => {
              const lock = pluginLocks[m.id];
              const status = headerIconStatus(lock, webRTCManager.userId);
              const owner = pluginOwnerOf(lock);
              const on = (moduleStates[m.id] || 'OFF') !== 'OFF';
              const statusText = status === 'free' ? 'frei' : status === 'mine' ? 'von dir gehalten' : `gesperrt, gehalten von ${personLabel(owner, people)}`;
              return (
                <button
                  key={m.id}
                  type="button"
                  data-plugin-id={m.id}
                  data-lock-status={status}
                  className={`am-ic am-${status === 'locked' ? 'lock' : status} ${activeNav === m.id ? 'am-cur' : ''}`}
                  style={{ ['--c' as string]: m.color, ['--u' as string]: personColor(owner, people) }}
                  onClick={() => handleNavSelect(m.id)}
                  aria-current={activeNav === m.id ? 'page' : undefined}
                  aria-label={`${m.name}, ${statusText}${on ? ', aktiv' : ''}`}
                  title={`${m.name} · ${statusText}`}
                >
                  <HolderTag status={status} name={personLabel(owner, people)} color={personColor(owner, people)} />
                  <AmSvg d={AM_ICON[m.id]} />
                  <span>{m.short}</span>
                  {on && <i className="am-ondot" aria-hidden="true" />}
                </button>
              );
            })}
          </nav>

          <div className="am-hr am-hr3">
            <button type="button"
              onClick={() => { if (mainHolder) toggleVisuals(); }}
              disabled={!mainHolder}
              className={`am-vistg ${visualsOn ? 'am-on' : ''}`}
              aria-label="Visual-Liveshow öffnen"
              aria-pressed={visualsOn}
              title={mainHolder ? 'Main-Visual an/aus (Ausgabe auf /visual-out)' : `Main-Visual ${visualsOn ? 'an' : 'aus'} – schalten darf nur der Mixer-Halter`}
            >
              <AmSvg d={AM_PATH.visual} />
              <span>VISUALS</span>
              <i>{visualsOn ? 'AN' : 'AUS'}</i>
            </button>
            <div className="am-usermenu">
            <div className="am-users" role="status" aria-live="polite" title="Wer ist in der Session (max. 4 Nutzer)">
              {[0, 1, 2, 3].map((k) => {
                const p = people.people[k];
                return (
                  <span
                    key={k}
                    className={`am-uav ${p ? '' : 'am-away'}`}
                    style={{ ['--u' as string]: p?.color ?? '#445a82' }}
                    title={p ? `${p.name}${p.me ? ' · du' : ''}` : 'Platz frei'}
                  >
                    {p ? p.no : ''}
                  </span>
                );
              })}
              <span className="am-ucount" style={{ color: sessionFull ? 'var(--hot)' : undefined }}>
                {offline ? 'SESSION –/4' : sessionFull ? 'SESSION VOLL' : `SESSION ${sessionMembers + 1}/4`}
              </span>
              {Object.entries(remoteNav).slice(0, 3).map(([userId, nav]) => (
                <span key={userId} className="am-hint" style={{ marginLeft: 4, color: personColor(userId, people), fontSize: 10 }} title="Wo die anderen gerade sind">
                  {personLabel(userId, people)}→{nav.pluginId}
                </span>
              ))}
            </div>
            <div className="am-menuwrap">
              <button type="button"
                onClick={() => setMenuOpen((v) => !v)}
                className={`am-menubtn ${menuOpen ? 'am-on' : ''}`}
                aria-label="Menü"
                aria-expanded={menuOpen}
                aria-haspopup="true"
                title="Einstellungen und Menü"
              >
                <AmSvg d={AM_PATH.gear} />
              </button>
              {menuOpen && (
                <div className="am-box am-menu" role="group" aria-label="Menü" onKeyDown={(e) => { if (e.key === 'Escape') setMenuOpen(false); }}>
                  <button type="button" className="am-mi" onClick={() => { setSettingsOpen(true); setMenuOpen(false); }} aria-label="Audio / I-O Einstellungen öffnen">
                    <AmSvg d={AM_PATH.gear} /> Einstellungen · Audio / I-O
                  </button>
                  <div className="am-mi am-mi-info am-people" aria-label="In der Session">
                    {people.people.map((p) => (
                      <span key={p.userId}><i aria-hidden="true" style={{ ['--u' as string]: p.color }} />{p.name}{p.me ? ' (du)' : ''}</span>
                    ))}
                  </div>
                  <AiSwitch mainHolder={mainHolder} onNotice={setModeNotice} />
                  <FleetPower mainHolder={mainHolder} />
                  <a className="am-mi" href="/logout">Name ändern oder abmelden</a>
                  <div className="am-mi am-mi-row"><OutputsPanel /> <span>Ausgänge (Main Audio, Main Visual, Nutzer)</span></div>
                  <div className="am-mi am-mi-row"><Scratchpad /> <span>Projekt-Clipboard</span></div>
                  <button type="button" className={`am-mi ${scratchOpen ? 'am-on' : ''}`} onClick={() => { setScratchOpen((v) => !v); setMenuOpen(false); }} aria-label="Zwischenspeicher" aria-pressed={scratchOpen}>
                    <AmSvg d={AM_PATH.board} /> Zwischenspeicher der Session
                  </button>
                  {deviceLayout.fullscreen.supported && !deviceLayout.standalone && deviceLayout.layout !== 'desktop' && (
                    <button type="button" className="am-mi"
                      onClick={() => (deviceLayout.fullscreen.active ? exitAppFullscreen() : requestAppFullscreen())}
                      aria-label={deviceLayout.fullscreen.active ? 'Vollbild beenden' : 'Vollbild'}
                      aria-pressed={deviceLayout.fullscreen.active}
                    >
                      <AmSvg d={deviceLayout.fullscreen.active ? AM_PATH.unfull : AM_PATH.full} /> {deviceLayout.fullscreen.active ? 'Vollbild beenden' : 'Vollbild'}
                    </button>
                  )}
                  <div className="am-mi am-mi-info" data-testid="layout-label" title="Erkanntes Format und Auflösung">{deviceLayout.label}</div>
                </div>
              )}
            </div>
            </div>
          </div>
        </header>
        <CapabilityNotice />

        <StudioMastergraph bpm={bpm} isPlaying={isPlaying} mainHolder={mainHolder} />
      </div>

      {/* Icon-Toolbar entfernt (doppelte Navigation, kein Mehrwert). */}

      {/* Rack-Liste: alle Module als Streifen (Signalweg steht im mixerMONK, wie im Entwurf). */}
      <div className="am-rack">
        {deviceLayout.installHint && (
          <div role="note" data-testid="install-hint" className="flex items-center gap-2 rounded-lg border border-amber-400/30 bg-amber-950/40 px-3 py-2 text-[11px] text-amber-100">
            <span className="flex-1">Vollbild auf diesem Gerät: im Browser <b>Teilen → „Zum Home-Bildschirm“</b> wählen und das Studio von dort starten.</span>
            <button type="button" onClick={dismissInstallHint} aria-label="Hinweis schließen" className="px-2 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-bold cursor-pointer">✕</button>
          </div>
        )}
        {modeNotice && (
          <p role="status" aria-live="polite" className="am-toast am-toast-error am-toast-mode">{modeNotice}</p>
        )}
        {RACK_ORDER.map((id, index) => {
          const plugin = getPluginRegistry().find(p => p.id === id);
          if (!plugin) return null;
          if (id === 'ai') return null;
          const me = webRTCManager.userId;
          const lock = pluginLocks[id];
          const owner = pluginOwnerOf(lock);
          const mode = pluginModeOf(id, moduleStates[id], lock);
          const ownedByMe = owner === me;
          const lockedByOther = !!owner && owner !== me;
          const ownerLabel = owner ? personLabel(owner, people) : null;
          const panelOpen = pluginPanelOpen(id, mode, owner, me);
          const delegatedByMe = delegations[id]?.delegatedBy === me && mode === 'AI';
          const peers = sessionPeers.filter((m) => m.userId !== me);
          const wdChannel = watchdogChannelOf(id, watchdogState);
          const wdTrip = wdChannel ? watchdogState[wdChannel] : undefined;
          const wdBadge = wdChannel && wdTrip ? (
            <span data-watchdog={id} className="am-btn" style={{ borderColor: 'rgba(248,113,113,.6)', color: '#fecaca' }}>
              {wdTrip.reason === 'nan' ? 'NaN' : 'Übersteuerung'} – stumm
              {(ownedByMe || delegatedByMe) && (
                <button type="button" className="am-btn" data-watchdog-reset={id} style={{ marginLeft: 6 }}
                  onClick={() => {
                    audioEngine.resetV2Watchdog(wdChannel);
                    webRTCManager.sendWorkletWatchdogReset({ channel: wdChannel, delegationGeneration: delegatedByMe ? delegations[id]?.generationId : undefined });
                  }}>Wieder einschalten</button>
              )}
            </span>
          ) : null;
          return (
            <RackRow
              key={id}
              id={id}
              name={plugin.name}
              short={plugin.short}
              number={String(index + 1).padStart(2, '0')}
              icon={plugin.icon}
              mode={mode}
              ownerLabel={ownerLabel}
              delegateLabel={mode === 'AI' && !owner && delegations[id] ? personLabel(delegations[id].delegatedBy, people) : null}
              delegateColor={personColor(delegations[id]?.delegatedBy, people)}
              ownerColor={personColor(owner, people)}
              ownedByMe={ownedByMe}
              lockedByOther={lockedByOther}
              panelOpen={panelOpen}
              summary={pluginSummary(id, mode, owner, me, ownerLabel ?? '')}
              running={mode !== 'OFF' && isPlaying}
              onModeChange={(mode) => { void selectMode(id, mode); }}
              keepMounted={id === 'mixer' || delegatedByMe}
              playable={isSyncPlugin(id)}
              cycleLockedReason={
                id === 'mixer'
                  ? 'mixerMONK ist immer an und nicht schließbar. Der Halter kann ihn nur übergeben.'
                  : lockedByOther
                    ? `Belegt von ${ownerLabel}. Der DJ kann per Anfrage übernehmen.`
                    : undefined
              }
              sync={isSyncPlugin(id) ? {
                on: isPluginSynced(id),
                disabled: !ownedByMe,
                onToggle: () => { if (ownedByMe) setPluginSync(id, !isPluginSynced(id)); },
              } : undefined}
              headerExtra={wdBadge || (mainHolder && lockedByOther) || (ownedByMe && takeover.taken.includes(id)) || (id === 'mixer' && ownedByMe) ? (
                <>
                  {wdBadge}
                  {mainHolder && lockedByOther && id !== 'mixer' && (
                    <button type="button" className="am-btn" data-takeover-request={id}
                      disabled={takeover.outgoing?.pluginId === id}
                      onClick={() => { void takeover.request(id); }}>
                      {takeover.outgoing?.pluginId === id ? `Anfrage… ${takeover.secondsLeft}s` : 'Übernehmen'}
                    </button>
                  )}
                  {ownedByMe && takeover.taken.includes(id) && (
                    <button type="button" className="am-btn" data-takeover-return={id}
                      onClick={() => { void takeover.giveBack(id); }}>Zurückgeben</button>
                  )}
                  {id === 'mixer' && ownedByMe && (<>
                  {peers.length > 0 && (
                    <select
                      aria-label="mixerMONK übergeben"
                      className="am-sel"
                      style={{ fontSize: 11, padding: '2px 6px' }}
                      value=""
                      onChange={(e) => { if (e.target.value) { flushPluginSettings('mixer'); transferLock('mixer', e.target.value); } }}
                    >
                      <option value="">Übergeben an …</option>
                      {peers.map((m) => <option key={m.socketId} value={m.userId}>{personLabel(m.userId, people)}</option>)}
                    </select>
                  )}
                  </>)}
                </>
              ) : undefined}
              onCopy={() => {
                try {
                  // P1-4: Plugin-State inkl. aktuellem Session-Snapshot in die
                  // Zwischenablage kopieren (gültiges JSON für Clipboard-Roundtrip).
                  const snapshot = buildSessionSnapshot(moduleStates, bpm, isPlaying);
                  void navigator.clipboard?.writeText(JSON.stringify({
                    pluginId: id,
                    name: plugin.name,
                    state: moduleStates[id] || 'OFF',
                    mode,
                    snapshot,
                    ts: Date.now(),
                  }, null, 2));
                } catch { /* Clipboard nicht verfügbar */ }
              }}
              onLoadScratch={(entry) => {
                // Scratchpad-Eintrag auf ein eigenes Modul gezogen: passt der
                // Eintrag zum Modul, wird es aktiviert (ON). Nur der Halter darf das.
                if (!ownedByMe || id === 'mixer') return;
                if (entry.id === id && (entry.state === 'ON' || entry.state === 'PRO' || entry.state === 'AUTO_AI' || entry.state === 'AI')) {
                  setModuleState(id, (entry.state === 'AUTO_AI' || entry.state === 'AI') && hasAiMode(id) ? 'AUTO_AI' : 'PRO');
                }
              }}
            >
              {isMainProcessor(id) && (panelOpen || id === 'mixer') && <BackendMainProcessorControls pluginId={id} disabled={!ownedByMe} />}
              <MoaAssistant pluginId={id} autoMode={delegations[id]?.delegatedBy === me && mode === 'AI'}
                onFailure={(_id, kept) => setModeNotice(kept
                  ? `${plugin.name}: KI abgebrochen. Der letzte Stand läuft weiter, du hast das Plugin wieder.`
                  : `${plugin.name}: KI abgebrochen, das Plugin ist jetzt aus.`)} />
              {(panelOpen || id === 'mixer' || delegatedByMe) && <SafeModuleBoundary key={delegatedByMe ? delegations[id].generationId : 'manual'} name={plugin.name}>{renderRackContent(plugin)}</SafeModuleBoundary>}
            </RackRow>
          );
        })}
      </div>

      {/* Einheitliche Audio-Kontextaktion (Click/Touch) – globaler Host. */}
      <AudioActionMenuHost />

      {/* Touch-Fallback: armiertes Sample global anzeigen */}
      {pendingSample && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 px-4 py-2.5 rounded-full bg-fuchsia-600/90 border border-fuchsia-300/60 text-white text-[10px] font-mono tracking-widest shadow-[0_8px_30px_rgba(217,70,239,0.5)] backdrop-blur">
          <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
          <span className="max-w-[220px] truncate">{pendingSample.name}</span>
          <span className="text-fuchsia-100">→ Ziel antippen</span>
          <button type="button"
            onClick={() => setPendingSample(null)}
            aria-label="Sample-Auswahl aufheben"
            className="px-2 py-0.5 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-bold cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* FEST UNTEN (Betreiber 2026-10-07): aiMONK, dann perforMONK – für alle
          sichtbar, nicht schließbar, nicht verschiebbar. */}
      <AiMonkDock />
      <section id="rack-perfor" className="am-box am-fixedmod" style={{ ['--c' as string]: '#3ddc84' }} aria-label="perforMONK">
        <div className="am-sh">
          <span className="am-fixedico"><Gauge size={18} /></span>
          <div className="am-nm">
            <h2><em style={{ color: 'var(--c)' }}>perfor</em>MONK</h2>
            <span className="am-vb">Leistung und Telemetrie · fest für alle</span>
          </div>

          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="am-lbl">Dein Monitor</span>
            {mainHolder ? <span aria-label="DJ-Monitor">🎧 Main + DJ-Cue</span> : <select
              value={monitorMix} onChange={event => setMonitorMix(event.target.value as MonMix)}
              className="am-sel" aria-label="Dein Monitor-Mix">
              <option value="MIX">Main + eigene Plugins</option>
              <option value="PLUGIN_ONLY">Nur eigene Plugins</option>
            </select>}
            <MetronomeControl />
            <BinauralMonitorControl />
            <HeadphoneDeviceControl mainHolder={!!mainHolder} />
            {!mainHolder && monitorMix !== 'PLUGIN_ONLY' && privateMonitorStatus !== 'receiving' && backendMonitor.status !== 'playing'
              ? <span role="status" data-backend-monitor={backendMonitor.status} className="am-hint">
                  {backendMonitor.status === 'error' ? `Backend-Main-Monitor: ${backendMonitor.error}`
                    : backendMonitor.status === 'connecting' ? 'Backend-Main-Monitor verbindet…'
                    : privateMonitorStatus === 'error' ? 'Main-Monitor nicht verbunden' : 'Main-Monitor verbindet…'}
                </span> : null}
          </div>
        </div>
        <div className="am-sb">
          {/* UI-2026-11-06-001: perforMONK rendert seinen (lazy) Terminal
              IMMER - ohne eigene Grenze riss ein fehlgeschlagener Chunk die
              ganze Studio-UI mit. Grenze jetzt hier, Fehler bleibt im Modul. */}
          <SafeModuleBoundary name="perforMONK">
            <Suspense fallback={<div className="am-hint">Lade perforMONK…</div>}>
              <PerformanceMonitorTerminal />
            </Suspense>
          </SafeModuleBoundary>
        </div>
      </section>


      <TakeoverHost ask={takeover.ask} secondsLeft={takeover.secondsLeft} notices={takeover.notices}
        onAnswer={(accept) => { void takeover.answer(accept); }} onExtend={takeover.extend} />

      {/* Settings / Audio-I/O */}
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      {/* VisualMONK Liveshow (Ghostuser 6 / Beamer) – guarded, default aus */}
      {visualOpen && (
        <SafeModuleBoundary name="Visuals">
          <Suspense fallback={null}>
            <VisualMonkOverlay onClose={() => { setVisualOpen(false); storageSetJson(VISUALS_KEY, false); setVisualsOn(false); }} />
          </Suspense>
        </SafeModuleBoundary>
      )}

      {/* P1-4 (D9): Session-Zwischenspeicher – Overlay-Sidebar */}
      <SessionScratchpadPanel
        open={scratchOpen}
        onClose={() => setScratchOpen(false)}
        onSaveSnapshot={handleSaveScratchSnapshot}
        onLoadSnapshot={handleLoadScratchSnapshot}
      />

      {/* PROD-P0-005: Rechtstexte in JEDER Studio-Ansicht erreichbar. Die
          Abnahmebedingung verlangt die Verlinkung „im Footer jeder Ansicht" –
          dieser Block liegt im gemeinsamen Layout-Abschluss, den alle Ansichten
          teilen (die Startseite oben hat zusätzlich einen eigenen Hinweis). Es
          sind oeffentliche Server-Seiten ohne Zugangstoken, daher neuer Tab. */}
      <footer className="mt-10 flex items-center justify-center gap-3 text-[9px] font-mono tracking-[0.25em] uppercase text-neutral-400">
        <LegalLinks linkClassName="hover:text-cyan-300 transition-colors" trailing />
        {/* AUDIT-2026-10-30-P1-018: sichtbarer Autosave-Sync-Status. Vorher war
            ein 503 (R2 nicht konfiguriert) im Client unsichtbar; jetzt steht hier,
            ob der Server den letzten Stand bestätigt hat (Grund im Tooltip). */}
        <span
          title={sessionAutosave.sync.lastError
            ?? (sessionAutosave.sync.lastKey ? `bestätigt: ${sessionAutosave.sync.lastKey}` : 'noch nichts gesendet')}
          className={sessionAutosave.sync.state === 'failed' ? 'text-amber-400' : undefined}
        >
          Autosave {describeAutosaveSync(sessionAutosave.sync)}
        </span>
      </footer>
    </div>
    </div>
    </>
  );
}
