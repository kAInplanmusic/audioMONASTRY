/**
 * audioMONASTRY · Schnittstelle nativer Audio-Backends (ASIO/CoreAudio/PipeWire/WASAPI)
 * ====================================================================================
 * Vertrag für `NativeRuntimeAudioBackend` (Rust-Prototyp `services/audio-runtime`,
 * nicht in der Web-App verdrahtet). Die Geräteverwaltung der App ist
 * `src/utils/audioDeviceManager.ts`.
 */
export type AudioDeviceBackendKind = 'asio' | 'coreaudio' | 'pipewire' | 'wasapi';

type AudioDeviceState = 'disconnected' | 'connected' | 'opened' | 'running';

export interface AudioDeviceCapabilities {
  /** Unterstützte Samplerates (leer = unbekannt, nicht annehmen!). */
  sampleRates: number[];
  /** Unterstützte Puffergrößen in Samples (leer = unbekannt). */
  bufferSizes: number[];
  inputChannels: number;
  outputChannels: number;
  /** Unterstützte Bit-Tiefen (leer = unbekannt). */
  bitDepths?: number[];
}

export interface AudioLatencyInfo {
  inputLatencyMs: number;
  outputLatencyMs: number;
  roundTripMs: number;
  bufferMs: number;
  /** Sicherheits-Offset für Scheduling (Backend-spezifisch). */
  safetyOffsetMs: number;
}

export interface AudioDevice {
  id: string;
  name: string;
  backend: AudioDeviceBackendKind;
  inputChannels: number;
  outputChannels: number;
  isDefault: boolean;
  state: AudioDeviceState;
  /** Vom Backend gemeldete Fähigkeiten (NIE hart annehmen). */
  capabilities?: AudioDeviceCapabilities;
  /** Aktuelle Latenz (nur nach open() bzw. aus Backend-Metriken). */
  latency?: AudioLatencyInfo;
}

type AudioDeviceEventKind = 'CONNECTED' | 'DISCONNECTED' | 'CHANGED' | 'RECONNECTED';

export interface AudioDeviceEvent {
  kind: AudioDeviceEventKind;
  device: AudioDevice;
  at: number;
}

export interface IAudioDeviceBackend {
  readonly kind: AudioDeviceBackendKind;
  readonly available: boolean;
  listDevices(): Promise<AudioDevice[]>;
  open(deviceId: string): Promise<void>;
  close(): Promise<void>;
  /** Startet den Stream (nach open). */
  start(): Promise<void>;
  /** Stoppt den Stream (Gerät bleibt offen). */
  stop(): Promise<void>;
  /** Fähigkeiten eines Geräts abfragen (darf NIE raten). */
  getCapabilities(deviceId: string): Promise<AudioDeviceCapabilities>;
  /** Aktuelle Latenz-Metriken (nach open/start). */
  getLatency(deviceId: string): Promise<AudioLatencyInfo>;
  /** Device-Wechsel beobachten (Hot-Plug). */
  onDeviceChange: (cb: (event: AudioDeviceEvent) => void) => () => void;
}
