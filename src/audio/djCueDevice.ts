/**
 * TODO G7: DJ-Cue auf eigenem Kopfhörergerät (nur Mixer-Halter, privat).
 * ======================================================================
 * Pioneer-Logik: Kopfhörer = Cue/Mix-Überblendung mit eigener Lautstärke,
 * Main bleibt auf dem Monitor/Booth-Gerät (AudioContext-Ausgang).
 *
 * - Der zweite Ausgang des V2-Monitor-Worklets geht über eine eigene
 *   MediaStreamDestination + Audio-Element (`setSinkId`) auf das Gerät
 *   (`LocalHeadphoneDevice`, Geräteliste über `utils/mediaDevices`).
 * - Nur Arbeitsspeicher: keine Ablage auf dem Gerät, nichts in der Session.
 * - Scheitert/verschwindet das Gerät, fällt der Cue auf Standard zurück
 *   (wie bisher im Monitor-Mix auf dem Main-Monitor-Gerät).
 * - Nicht-Mixer-Halter: wirkungslos; die Facade ignoriert den Kopfhörer-Cue.
 * - Kein Weg ins gemeinsame Main: Ausgang 1 hängt nur am privaten Gerät.
 */
import type { V2LiveSink } from '../core/audio/backends/V2LiveSink';
import { LocalHeadphoneDevice } from './spatial/localHeadphoneDevice';

export interface CueDeviceHandle { destination: AudioNode; dispose(): void }
export interface CueMixSettings { mix: number; gain: number }

export interface DjCueDeviceDeps {
  sink: Pick<V2LiveSink, 'getAudioContext' | 'isConnected' | 'setCueOutput'>;
  /** Facade/Engine: Kopfhörer-Cue im Monitorplan setzen (`null` = Cue im Monitor-Mix). */
  setCueDevice(cfg: CueMixSettings | null): void;
  /** Ist der lokale Nutzer Mixer-Halter? */
  isMixerHolder(): boolean;
  createDevice?(ctx: AudioContext, deviceId: string): Promise<CueDeviceHandle>;
}

type Listener = (activeId: string | null) => void;

const clamp01 = (v: number, fb: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fb);

export class DjCueDeviceController {
  private device: CueDeviceHandle | null = null;
  private deviceId: string | null = null;
  private generation = 0;
  private settings: CueMixSettings = { mix: 0, gain: 0.8 };
  private readonly listeners = new Set<Listener>();

  constructor(private readonly deps: DjCueDeviceDeps) {}

  /** Aktives eigenes Kopfhörergerät des DJ-Cues oder `null` (Standard). */
  get activeDeviceId(): string | null { return this.deviceId; }
  get mixSettings(): CueMixSettings { return { ...this.settings }; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Legt den DJ-Cue auf `deviceId`. Rückgabe nennt das tatsächlich aktive Gerät;
   * bei Fehler `deviceId: null` und `fallbackError` (Cue wieder im Monitor-Mix).
   */
  async start(deviceId: string | null): Promise<{ deviceId: string | null; fallbackError?: string }> {
    const generation = ++this.generation;
    this.release();
    if (!deviceId) return { deviceId: null };
    if (!this.deps.isMixerHolder()) return { deviceId: null, fallbackError: 'nur für den Mixer-Halter' };
    const ctx = this.deps.sink.getAudioContext();
    if (!ctx || !this.deps.sink.isConnected) return { deviceId: null, fallbackError: 'Monitor nicht verbunden' };
    let device: CueDeviceHandle;
    try {
      device = await (this.deps.createDevice ?? ((c, id) => LocalHeadphoneDevice.create(c, id)))(ctx, deviceId);
    } catch (error) {
      if (generation !== this.generation) throw error;
      return { deviceId: null, fallbackError: error instanceof Error ? error.message : String(error) };
    }
    if (generation !== this.generation || this.deps.sink.getAudioContext() !== ctx || !this.deps.isMixerHolder()) {
      device.dispose();
      return { deviceId: null, fallbackError: 'Aktivierung überholt' };
    }
    if (!this.deps.sink.setCueOutput(device.destination)) {
      device.dispose();
      return { deviceId: null, fallbackError: 'Kopfhörerausgang nicht anschließbar' };
    }
    this.device = device;
    this.deviceId = deviceId;
    this.deps.setCueDevice({ ...this.settings });
    this.emit();
    return { deviceId };
  }

  /** Cue/Mix (0 = nur Cue, 1 = nur Main) und Kopfhörerpegel (0..1). */
  setMix(settings: Partial<CueMixSettings>): void {
    this.settings = {
      mix: settings.mix === undefined ? this.settings.mix : clamp01(settings.mix, this.settings.mix),
      gain: settings.gain === undefined ? this.settings.gain : clamp01(settings.gain, this.settings.gain),
    };
    if (this.device) this.deps.setCueDevice({ ...this.settings });
  }

  /** Zurück auf Standard (Cue im Monitor-Mix), z. B. Gerät weg oder Halter gewechselt. */
  stop(): void {
    ++this.generation;
    this.release();
  }

  private release(): void {
    const had = this.device !== null;
    this.deps.sink.setCueOutput(null);
    this.device?.dispose();
    this.device = null;
    this.deviceId = null;
    this.deps.setCueDevice(null);
    if (had) this.emit();
  }

  private emit(): void {
    for (const l of this.listeners) l(this.deviceId);
  }
}
