import { controlBus } from '../core/events/ControlBus';
import React, { useState, useEffect, useRef, useSyncExternalStore } from 'react';
import { Settings, Volume2, Mic, SlidersHorizontal, MonitorSpeaker, X } from 'lucide-react';
import * as Tone from '../core/audio/compat/nativeAudioKit';
import { storageGet, storageSet } from '../utils/storage';
import { enumerateMediaDevices } from '../utils/mediaDevices';
import { isXonarU7 } from '../core/spatial/roomPlanner';
import { audioDeviceManager } from '../utils/audioDeviceManager';
import { aggregationStatus } from '../utils/audioAggregator';
import { SPATIAL_SETUPS } from '../utils/spatialMath';
import { audioEngine } from '../utils/audioEngine';
import { sfuTransport } from '../core/transport/MediasoupTransport';
import { webRTCManager } from '../utils/WebRTCManager';
import { isWebMidiSupported, requestWebMidiAccess } from '../utils/midiAccess';
import { CloudStatusBadge } from './CloudStatusBadge';
import { AiStartModeBadge } from './AiStartModeBadge';
import { MIDIControllerTerminal } from './MIDIControllerTerminal';
import { connectMidiMappings } from '../hooks/useMappingApply';
import { MONK_INTERFACE_ID, isMonkInterfaceCard, monkInterface } from '../audio/spatial/monkInterface';
import { MonkInterfaceOption, MonkInterfaceStatus } from './MonkInterfaceOption';

/**
 * SettingsDialog – Audio-I/O & Device-Auswahl
 * -------------------------------------------
 * - Output (Soundkarte/Ausgabegerät) via `AudioContext.setSinkId()`.
 * - Input (Mikrofon/Line-in) via `getUserMedia`/`enumerateDevices()`.
 * - Sample-Rate & Buffer als Routing-Hinweis.
 * - Monitor-Routing-Flag (Stereo/DAW/Spatial).
 *
 * Alles wird in localStorage persistiert.
 */

interface SettingsStore {
  outputDeviceId: string;
  inputDeviceId: string;
  sampleRate: number;
  bufferHint: 'interactive' | 'balanced' | 'playback';
  stereoMode: 'STEREO' | '2.1' | 'DAW' | 'SPATIAL';
  /** P2-3/D10: konkretes Master-Ausgabe-Layout (2.0/2.2/4.0/4.1/4.2 …). */
  masterLayout: string;
  monitorGain: number;
  transportMode: 'p2p' | 'sfu';
  midiEnabled: boolean;
  /** P1-3: true sobald der Nutzer manuell ein Gerät gewählt hat (kein Auto-Override mehr). */
  outputOverride: boolean;
}

const DEFAULT_SETTINGS: SettingsStore = {
  outputDeviceId: '',
  inputDeviceId: '',
  sampleRate: 48000,
  bufferHint: 'interactive',
  stereoMode: 'STEREO',
  masterLayout: '2.0',
  monitorGain: 0.8,
  transportMode: 'p2p',
  midiEnabled: false,
  outputOverride: false,
};

/** P-1: Sensitiv-Daten-Felder, die NICHT persistiert werden (nur im Speicher für die Session). */
const SENSITIVE_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  'outputDeviceId',
  'inputDeviceId',
  'midiDeviceIds', // falls später hinzugefügt
]);

/** Entfernt sensible Felder vor der Persistenz (P-1). */
function sanitizeForStorage(settings: SettingsStore): SettingsStore {
  const sanitized = { ...settings };
  for (const key of SENSITIVE_SETTINGS_KEYS) {
    delete sanitized[key as keyof SettingsStore];
  }
  return sanitized;
}

const getStored = (): SettingsStore => {
  try {
    const raw = storageGet('audiomonastry_audio_settings');
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return DEFAULT_SETTINGS;
};

const useAudioSettings = () => {
  const [settings, setSettings] = useState<SettingsStore>(getStored);
  const persist = (next: SettingsStore) => {
    setSettings(next);
    try { 
      // P-1: Sensible Geräte-IDs nicht persistieren
      storageSet('audiomonastry_audio_settings', JSON.stringify(sanitizeForStorage(next))); 
    } catch { /* ignore */ }
  };
  return { settings, update: persist };
};

/**
 * RT-AUDIT-P1-012: Sample-Rate und Latenz-Profil wirken nur beim Erzeugen des
 * AudioContext. Zeigt ehrlich, was gerade aktiv ist und ob die Auswahl schon greift.
 */
const ContextConfigNote: React.FC = () => {
  const cfg = audioEngine.getAudioContextConfig();
  const desiredRate = cfg.desired.sampleRate ? `${cfg.desired.sampleRate} Hz` : 'Gerätestandard';
  if (!cfg.active) {
    return (
      <p className="text-[9px] text-neutral-500 -mt-3 mb-5 font-mono">
        Audio noch nicht gestartet – {desiredRate} · {cfg.desired.latencyHint ?? 'Browser-Standard'} wird beim Start übernommen.
      </p>
    );
  }
  const activeLine = `Aktiv: ${cfg.active.sampleRate} Hz · ${cfg.active.latencyHint ?? 'Browser-Standard'}`;
  return (
    <p className={`text-[9px] -mt-3 mb-5 font-mono ${cfg.restartRequired ? 'text-amber-400' : 'text-neutral-500'}`}>
      {activeLine}
      {cfg.active.optionsRejected ? ' (gewünschte Werte vom Browser/Gerät abgelehnt)' : ''}
      {cfg.restartRequired ? ` – gewählt: ${desiredRate} · ${cfg.desired.latencyHint ?? 'Browser-Standard'}; greift erst mit einem neuen Audio-Context.` : ''}
    </p>
  );
};

export const SettingsDialog: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const { settings, update } = useAudioSettings();
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([]);
  const monkSelected = useSyncExternalStore(monkInterface.subscribe, () => monkInterface.getState().enabled);
  // Gespeicherte Wahl nach dem Laden der Seite wieder aufnehmen.
  useEffect(() => {
    if (getStored().outputDeviceId === MONK_INTERFACE_ID) monkInterface.setEnabled(true);
  }, []);
  useEffect(() => (open ? monkInterface.watch() : undefined), [open]);
  const [inputDevices, setInputDevices] = useState<MediaDeviceInfo[]>([]);
  const [sinkSupported, setSinkSupported] = useState<boolean>(true);
  const [xonarCount, setXonarCount] = useState(0);
  const [midiSupported] = useState(() => isWebMidiSupported());
  const [midiInputCount, setMidiInputCount] = useState(0);
  const [midiOutputCount, setMidiOutputCount] = useState(0);
  const [midiError, setMidiError] = useState<string | null>(null);
  const [controllerOpen, setControllerOpen] = useState(false);
  useEffect(() => {
    const openController = () => setControllerOpen(true);
    const unlearn = controlBus.on('monk:midi-learn', openController);
    const unmapping = controlBus.on('monk:midi-mapping', openController);
    return () => { unlearn(); unmapping(); };
  }, []);
  const [latency, setLatency] = useState(() => audioDeviceManager.getLatencySnapshot());
  const [testToneActive, setTestToneActive] = useState(false);
  const stopTestTone = useRef<(() => void) | null>(null);
  const dialogOpen = useRef(false);
  // Dialog zu = Testton aus.
  useEffect(() => {
    dialogOpen.current = open;
    if (!open) return undefined;
    return () => {
      dialogOpen.current = false;
      stopTestTone.current?.();
      stopTestTone.current = null;
      setTestToneActive(false);
    };
  }, [open]);
  const [sfuStatus, setSfuStatus] = useState<'off' | 'connecting' | 'connected' | 'error'>('off');
  // F6: Klartextursache eines fehlgeschlagenen SFU-Verbindungsversuchs.
  const [sfuError, setSfuError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    // UI-2026-11-06-003: gespeicherten Pegel beim Öffnen in die Engine spiegeln
    // (die Engine liest ihn auch beim Start; hier wird ein geänderter Stand ohne
    // Neustart übernommen).
    try { audioEngine.setLocalMonitorGain(settings.monitorGain); } catch { /* Audio nicht initialisiert */ }
    const ctx = Tone.context.rawContext as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    // Kein synchroner setState-Aufruf im Effect-Body.
    void Promise.resolve().then(() => setSinkSupported(!!ctx?.setSinkId));

    const refresh = () => {
      enumerateMediaDevices()
        .then(devs => {
          const outs = devs.filter(d => d.kind === 'audiooutput' && !isMonkInterfaceCard(d.label || ''));
          setOutputDevices(outs);
          setInputDevices(devs.filter(d => d.kind === 'audioinput'));
          setXonarCount(outs.filter(d => isXonarU7(d.label || d.deviceId)).length);
          setLatency(audioDeviceManager.getLatencySnapshot());
          // P1-3/D21: Default-Ausgabe automatisch wählen – erst Xonar U7,
          // sonst erste USB-/Audio-Interface-Soundkarte, sonst System-Default.
          // Nur wenn der Nutzer noch kein Gerät manuell gewählt hat.
          if (!settings.outputOverride && !settings.outputDeviceId && outs.length > 0) {
            const xonar = outs.find(d => isXonarU7(d.label || d.deviceId));
            const usb = outs.find(d => /usb|audio interface|soundflower|blackhole/i.test(d.label || ''));
            const preferred = xonar ?? usb;
            if (preferred) {
              update({ ...settings, outputDeviceId: preferred.deviceId });
              void audioDeviceManager.applyOutput(preferred.deviceId).catch(() => { /* Browser-Default bleibt */ });
            }
          }
        })
        .catch(() => { /* Permission/Hardware nicht verfügbar */ });
    };
    refresh();
    audioDeviceManager.startMonitoring();
    const off = audioDeviceManager.onDeviceChange(() => refresh());
    return () => {
      off();
      audioDeviceManager.stopMonitoring();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh nutzt absichtlich den aktuellen settings-Snapshot nur beim Öffnen
  }, [open]);

  const applyOutput = async (deviceId: string) => {
    update({ ...settings, outputDeviceId: deviceId, outputOverride: true });
    try {
      await audioDeviceManager.selectOutput(deviceId);
    } catch (e) {
      console.warn('setSinkId fehlgeschlagen:', (e as Error).message);
    }
  };

  const applyInput = async (deviceId: string) => {
    update({ ...settings, inputDeviceId: deviceId });
    // Geräte-Wahl wird beim nächsten startLocalAudio genutzt; hier sofort
    // testen, damit Permission-/Device-Fehler sichtbar sind.
    await audioDeviceManager.applyInput(deviceId);
  };

  const applyMidi = async (enabled: boolean) => {
    update({ ...settings, midiEnabled: enabled });
    if (!enabled) { setMidiInputCount(0); setMidiOutputCount(0); return; }
    try {
      const info = await requestWebMidiAccess(true);
      setMidiInputCount(info.inputs);
      setMidiOutputCount(info.outputs);
      setMidiError(null);
      await connectMidiMappings();
    } catch (e) {
      setMidiError((e as Error).message);
    }
  };

  const applyTransportMode = async (mode: 'p2p' | 'sfu') => {
    update({ ...settings, transportMode: mode });
    if (mode === 'sfu') {
      setSfuStatus('connecting');
      setSfuError(null);
      try {
        await sfuTransport.connect('studio-session', 'local-user');
        // Session-/Plugin-State-Sync laeuft weiter ueber den Signaling-Socket,
        // nur der Media-Pfad wechselt auf die SFU (Producer/Consumer).
        webRTCManager.setSfuMode(true, sfuTransport);
        const verbunden = sfuTransport.connected;
        setSfuStatus(verbunden ? 'connected' : 'error');
        if (!verbunden) setSfuError('SFU-Socket meldet keinen verbundenen Zustand (Signalisierung antwortet nicht).');
      } catch (e) {
        // F6: Die Ursache sichtbar machen. Der haeufigste Fall ist NICHT ein
        // Netzfehler, sondern eine fehlende/ falsche SFU-Adresse - vorher
        // verband der Client same-origin und bekam die SPA-Auslieferung zurueck.
        const message = (e as Error).message;
        console.warn('SFU-Transport nicht verfügbar:', message);
        setSfuStatus('error');
        setSfuError(message);
        update({ ...settings, transportMode: 'p2p' });
      }
    } else {
      webRTCManager.setSfuMode(false, sfuTransport);
      sfuTransport.disconnect();
      setSfuStatus('off');
      setSfuError(null);
    }
  };

  const toggleTestTone = async () => {
    if (stopTestTone.current) {
      stopTestTone.current();
      stopTestTone.current = null;
      setTestToneActive(false);
      return;
    }
    const stop = await audioEngine.startDeviceTestTone();
    // Inzwischen geschlossen oder doppelt geklickt: kein Ton ohne Stopp-Knopf.
    if (!dialogOpen.current || stopTestTone.current) { stop?.(); return; }
    stopTestTone.current = stop;
    setTestToneActive(stop !== null);
  };

  if (!open) return null;

  return (
    <div
      role="button"
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
    >
      <div role="dialog" aria-modal="true" aria-label="Audio / I-O Einstellungen" className="w-full max-w-2xl max-h-full overflow-y-auto bg-neutral-900 border border-neutral-700 rounded-2xl p-6 shadow-2xl">
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-xl font-black text-white tracking-widest flex items-center gap-2">
            <Settings className="w-5 h-5 text-purple-500" /> AUDIO / I/O
          </h2>
          <button type="button" onClick={onClose} aria-label="Einstellungen schließen" autoFocus className="text-neutral-500 hover:text-white"><X className="w-5 h-5" /></button>
        </div>

        {/* Output */}
        <div className="mb-5">
          <label htmlFor="settings-output-device" className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 uppercase tracking-wider">
            <Volume2 className="w-3.5 h-3.5 text-emerald-500" /> Ausgabe (Soundkarte)
          </label>
          {!sinkSupported && <p className="text-[10px] text-amber-500 mb-1">Nur Browser-Umleitung; Soundcard muss im Browser gesetzt sein.</p>}
          <select
            id="settings-output-device"
            className="w-full bg-neutral-800 text-white p-2 rounded border border-neutral-700"
            value={monkSelected ? MONK_INTERFACE_ID : settings.outputDeviceId === MONK_INTERFACE_ID ? '' : settings.outputDeviceId}
            onChange={e => applyOutput(e.target.value)}
          >
            <option value="">Browser-Standard</option>
            {outputDevices.map(d => (
              <option key={d.deviceId} value={d.deviceId}>{d.label || 'Audio-Ausgabegerät'}</option>
            ))}
            <MonkInterfaceOption />
          </select>
          <MonkInterfaceStatus />
          <p className="text-[10px] text-neutral-500 mt-1 font-mono">
            Engine: {latency.state} · {latency.sampleRate || '—'} Hz · Base {latency.baseLatencyMs.toFixed(1)} ms · Out {latency.outputLatencyMs.toFixed(1)} ms · RT {latency.roundTripMs.toFixed(1)} ms
            <span className="text-neutral-600"> (Browser-Metriken, keine Device-Garantie)</span>
          </p>
          <p className="text-[10px] text-neutral-600 mt-1 font-mono">
            Native Runtime (cpal/WASAPI/CoreAudio/PipeWire): Desktop-Build erforderlich – im Browser nicht aktiv.
          </p>
          <div className="mt-2 flex flex-wrap gap-2"><CloudStatusBadge /><AiStartModeBadge /></div>
          {xonarCount > 0 && (
            <p className="text-[10px] text-lime-400 mt-1 font-mono">
              ✓ {xonarCount}× ASUS Xonar U7 erkannt (8 Kanäle je Gerät) – Spatial 12.x/18.x/24.x über den RAUMPLAN im Spatial-Modul zuweisen.
              {xonarCount < 3 && ' Für 24.x werden 3–4 U7 benötigt (OS-Aggregation: ASIO4ALL / PipeWire Combine-Sink).'}
            </p>
          )}
          {(() => {
            const agg = aggregationStatus();
            return (
              <details className="mt-2 text-[10px] text-neutral-400">
                <summary className="cursor-pointer font-mono text-neutral-300">
                  OS-Aggregation ({agg.os.toUpperCase()}) · Cross-Origin-Isolation:{' '}
                  <span className={agg.crossOriginIsolated ? 'text-emerald-400' : 'text-amber-400'}>
                    {agg.crossOriginIsolated ? 'AKTIV (SAB/WebGPU-Threads ✓)' : 'INAKTIV (Header fehlen)'}
                  </span>
                </summary>
                <div className="mt-2 space-y-1">
                  <p className="font-bold text-neutral-300">{agg.guide.title}</p>
                  {agg.guide.steps.map((s) => <p key={s}>{s}</p>)}
                  {agg.guide.command && <p className="font-mono text-lime-400">{agg.guide.command}</p>}
                </div>
              </details>
            );
          })()}
        </div>

        {/* Input */}
        <div className="mb-5">
          <label htmlFor="settings-input-device" className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 uppercase tracking-wider">
            <Mic className="w-3.5 h-3.5 text-rose-500" /> Eingang (Mikro/Line)
          </label>
          <select
            id="settings-input-device"
            className="w-full bg-neutral-800 text-white p-2 rounded border border-neutral-700"
            value={settings.inputDeviceId}
            onChange={e => applyInput(e.target.value)}
          >
            <option value="">System-Standard</option>
            {inputDevices.map(d => (
              <option key={d.deviceId} value={d.deviceId}>{d.label || 'Audio-Eingabegerät'}</option>
            ))}
          </select>
        </div>

        {/* Audio-Qualität */}
        <div className="grid grid-cols-2 gap-4 mb-5">
          <div>
            <label htmlFor="settings-sample-rate" className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 uppercase"><SlidersHorizontal className="w-3.5 h-3.5 text-blue-500" /> Sample-Rate</label>
            <select
              id="settings-sample-rate"
              className="w-full bg-neutral-800 text-white p-2 rounded border border-neutral-700"
              value={settings.sampleRate}
              onChange={e => {
                const sampleRate = Number(e.target.value);
                update({ ...settings, sampleRate });
                audioEngine.applyLatencyProfile(settings.bufferHint, sampleRate);
              }}
            >
              <option value={44100}>44,1 kHz (Standard)</option>
              <option value={48000}>48 kHz (Film/DAW)</option>
              <option value={96000}>96 kHz (High-End)</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-latency-profile" className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 uppercase"><SlidersHorizontal className="w-3.5 h-3.5 text-blue-500" /> Latenz-Profil</label>
            <select
              id="settings-latency-profile"
              className="w-full bg-neutral-800 text-white p-2 rounded border border-neutral-700"
              value={settings.bufferHint}
              onChange={e => {
                const bufferHint = e.target.value as SettingsStore['bufferHint'];
                update({ ...settings, bufferHint });
                audioEngine.applyLatencyProfile(bufferHint, settings.sampleRate);
              }}
            >
              <option value="interactive">Niedrig (Live/DJ)</option>
              <option value="balanced">Ausgeglichen</option>
              <option value="playback">Hoch (Mastering)</option>
            </select>
          </div>
        </div>
        <ContextConfigNote />

        {/* Kollaborations-Transport */}
        <div className="mb-5">
          <div className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 uppercase tracking-wider">
            <Mic className="w-3.5 h-3.5 text-purple-500" /> Kollaborations-Transport
          </div>
          <div className="grid grid-cols-2 gap-2">
            {(['p2p', 'sfu'] as const).map(mode => (
              <button type="button"
                key={mode}
                onClick={() => applyTransportMode(mode)}
                aria-pressed={settings.transportMode === mode}
                className={`p-2 rounded border text-xs font-bold tracking-wider uppercase ${
                  settings.transportMode === mode ? 'bg-purple-900/30 border-purple-500/60 text-purple-300' : 'bg-neutral-800 border-neutral-700 text-neutral-500'
                }`}
              >
                {mode === 'p2p' ? 'P2P (WebRTC)' : 'SFU (Mediasoup)'}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-neutral-500 mt-1">
            SFU verbindet den Mediasoup-Transport (10+-User-skalierbar). Media-Pfad läuft über die SFU; Session-/Plugin-State-Sync bleibt auf dem Signaling-Kanal.
          </p>
          <p className={`text-[10px] font-mono mt-1 ${
            sfuStatus === 'connected' ? 'text-emerald-400' : sfuStatus === 'error' ? 'text-red-400' : sfuStatus === 'connecting' ? 'text-amber-300' : 'text-neutral-600'
          }`}>
            {sfuStatus === 'connected' ? '● SFU verbunden (Producer/Consumer aktiv)'
              : sfuStatus === 'error' ? '● SFU nicht erreichbar – zurück auf P2P'
              : sfuStatus === 'connecting' ? '● verbinde mit SFU …'
              : '● SFU inaktiv (P2P aktiv)'}
          </p>
          {/* F6: Der Fehlerpfad muss die URSACHE nennen (fehlende Adresse vs.
              nicht erreichbarer Host) - sonst ist ein Fehlversuch nicht von
              einem Konfigurationsfehler zu unterscheiden. */}
          {sfuError && (
            <p className="text-[10px] text-red-300/80 mt-1 break-words" role="status" data-testid="sfu-error">
              {sfuError}
            </p>
          )}
        </div>

        {/* MIDI */}
        <div className="mb-5">
          <div className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 uppercase tracking-wider">
            <Mic className="w-3.5 h-3.5 text-lime-500" /> MIDI (Web MIDI)
          </div>
          <div className="flex items-center gap-3">
            <button type="button"
              onClick={() => applyMidi(!settings.midiEnabled)}
              disabled={!midiSupported}
              aria-pressed={settings.midiEnabled}
              className={`px-3 py-2 rounded border text-xs font-bold uppercase tracking-wider ${
                settings.midiEnabled ? 'bg-lime-900/30 border-lime-500/60 text-lime-300' : 'bg-neutral-800 border-neutral-700 text-neutral-500'
              } disabled:opacity-40`}
            >
              {settings.midiEnabled ? 'MIDI AN' : midiSupported ? 'MIDI AUS' : 'NICHT VERFÜGBAR'}
            </button>
            <span className="text-[10px] text-neutral-500 font-mono">
              {midiError ?? (!midiSupported ? 'Browser unterstützt kein Web MIDI – midi-bridge-Sidecar verwenden' : settings.midiEnabled ? `${midiInputCount} In / ${midiOutputCount} Out` : 'nicht verbunden')}
            </span>
          </div>
          <p className="text-[10px] text-neutral-500 mt-1">
            SysEx-fähig (nur Chromium/Edge). Für Safari/iOS den midi-bridge-Sidecar verwenden.
          </p>
          {/* ARCH-PLUGIN-005: controllerMONK ist kein Plugin mehr. Das
              Controller-Dashboard (Devices, Mapping, Presets, Transport) läuft
              als System-Layer hier in Settings → MIDI / Controllers. */}
          <button type="button"
            onClick={() => setControllerOpen(v => !v)}
            aria-pressed={controllerOpen}
            className="mt-2 w-full px-3 py-2 rounded border border-lime-500/40 bg-lime-500/5 text-lime-300 text-[10px] font-bold tracking-widest hover:bg-lime-500/15 transition-colors cursor-pointer"
          >
            {controllerOpen ? '▾ CONTROLLER-DASHBOARD AUSBLENDEN' : '▸ CONTROLLER-DASHBOARD (MIDI LEARN / MAPPING / DEVICES)'}
          </button>
          {controllerOpen && (
            <div className="mt-3 max-h-[60vh] overflow-y-auto rounded-lg border border-neutral-800">
              <MIDIControllerTerminal />
            </div>
          )}
        </div>

        {/* Routing / Ausgang */}
        <div className="mb-5">
          <label htmlFor="settings-master-layout" className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 uppercase"><MonitorSpeaker className="w-3.5 h-3.5 text-cyan-500" /> Master-Ausgabe-Layout</label>
          <select
            id="settings-master-layout"
            className="w-full bg-neutral-800 text-white p-2 rounded border border-neutral-700"
            value={settings.masterLayout}
            onChange={(e) => {
              const masterLayout = e.target.value;
              update({ ...settings, masterLayout });
              try { audioEngine.setSpatialSetup(masterLayout); } catch { /* Audio nicht initialisiert */ }
            }}
            title="Ausgabe-Layout: 2.0 / 2.1 / 2.2 / 4.0 / 4.1 / 4.2 …"
          >
            {SPATIAL_SETUPS.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
          </select>
          <p className="text-[10px] text-neutral-500 mt-1 font-mono">
            Modus: {settings.stereoMode} · Layout wird als Spatial-Bus-Konfiguration angewendet.
          </p>

          <label htmlFor="settings-stereo-mode" className="text-xs font-bold text-neutral-400 flex items-center gap-1.5 mb-2 mt-4 uppercase"><Volume2 className="w-3.5 h-3.5 text-cyan-500" /> 2.1-Crossover (Sub-Trennung)</label>
          <select
            id="settings-stereo-mode"
            className="w-full bg-neutral-800 text-white p-2 rounded border border-neutral-700"
            value={settings.stereoMode === '2.1' ? '2.1' : '2.0'}
            onChange={(e) => {
              const next = e.target.value === '2.1' ? '2.1' : 'STEREO';
              update({ ...settings, stereoMode: next });
              try { audioEngine.setStereoMode(e.target.value === '2.1' ? '2.1' : '2.0'); } catch { /* Audio nicht initialisiert */ }
            }}
            title="2.1: Sub < 90 Hz getrennt (Xonar U7); 2.0: Stereo/Phantom"
          >
            <option value="2.0">2.0 – Stereo (Phantom-Bass)</option>
            <option value="2.1">2.1 – Sub getrennt (LFE, z. B. Xonar U7)</option>
          </select>
          <p className="text-[10px] text-neutral-500 mt-1">
            Linkwitz-Riley-Crossover (90 Hz): L/R-Hochpass, Sub = LFE. DSP in <code>src/core/output/crossover.ts</code>, verifiziert durch <code>tests/crossover.test.ts</code>.
          </p>
        </div>

        <div className="mb-5 border border-cyan-900/50 rounded-lg p-3 bg-cyan-950/10 flex items-center gap-3">
          <button
            type="button"
            onClick={() => void toggleTestTone()}
            aria-pressed={testToneActive}
            className={`px-3 py-2 rounded border text-xs font-bold uppercase tracking-wider ${
              testToneActive ? 'bg-cyan-900/40 border-cyan-500/70 text-cyan-300' : 'bg-neutral-800 border-neutral-700 text-neutral-400'
            }`}
          >
            {testToneActive ? 'Testton stoppen' : 'Testton'}
          </button>
          <span className="text-[10px] text-neutral-500">
            440 Hz auf dem gewählten Ausgabegerät. Nur du hörst ihn, der Main bleibt unberührt.
          </span>
        </div>

        {/* Monitor-Gain – UI-2026-11-06-003: wirkt auf den lokalen Abhörweg. */}
        <div>
          <label htmlFor="settings-monitor-gain" className="text-xs font-bold text-neutral-400 mb-2 uppercase flex items-center justify-between">
            <span className="flex items-center gap-1.5"><MonitorSpeaker className="w-3.5 h-3.5 text-purple-500" /> Monitor-Kopfhörer-Pegel</span>
            <span className="text-purple-400" aria-hidden="true">{Math.round(settings.monitorGain * 100)}%</span>
          </label>
          <input
            id="settings-monitor-gain"
            type="range" min="0" max="1" step="0.01" value={settings.monitorGain}
            aria-valuetext={`${Math.round(settings.monitorGain * 100)} %`}
            aria-describedby="settings-monitor-gain-hint"
            onChange={e => {
              const monitorGain = Number.parseFloat(e.target.value);
              update({ ...settings, monitorGain });
              // Der Regler ist kein reiner Anzeige-Wert: er skaliert den eigenen
              // MAIN-Abhörweg im V2-Monitor-Graph (Master-Stream und andere
              // User bleiben unverändert).
              try { audioEngine.setLocalMonitorGain(monitorGain); } catch { /* Audio nicht initialisiert */ }
            }}
            className="w-full accent-purple-500"
          />
          <p id="settings-monitor-gain-hint" className="text-[10px] text-neutral-500 mt-1">
            Nur dieser Kopfhörer-/Monitorweg (V2-Monitor-Gain, 10-ms-Rampe) – nicht der Master und nicht der Master-Stream.
          </p>
        </div>
      </div>
    </div>
  );
};
