import type { SyntiMessage } from '../../instrument/synti/syntiBank';
import type { DrumPattern } from '../../sampler/drumSequence';
import type {DemoMotionState,DemoRoom} from '../../spatial/v2/demoMotion';
import { BackendMainSourceRing } from '../backendMainSourceTap';
import { deskEqDb } from '../../mixer/deskChannel';
import { recordStageBudget } from '../live/stageBudgetStats';
import type { WatchdogReason } from '../live/workletWatchdog';
import { MainExtras } from '../monitor/mainExtras';
import type { PluginAudioBlock } from '../../../plugins/plugin_interface';
/**
 * audioMONASTRY · V2LiveSink
 * ===========================
 * Browser-Adapter für den V2-Live-Output-Sink (Phase 1).
 *
 * Der Sink lädt den `v2-sink-processor` (AudioWorklet), verbindet ihn mit der
 * AudioContext-Destination und steuert den V2-Testton sowie Gain/Pan/Master
 * über Port-Nachrichten. Der eigentliche V2-Graph (`V2SinkEngine`) läuft im
 * AudioWorklet-Thread sample-genau; diese Klasse enthält nur die dünne
 * WebAudio-Verdrahtung.
 *
 * In Node/jsdom (Tests, CI) sind alle Aufrufe sichere No-Ops.
 *
 * RT-AUDIT-P0-007: Fehler des Prozessors (`processorerror` = Prozessor tot,
 * `render-error`/`message-error` = im Worklet gefangen) gehen an `onFault`.
 * Die Reaktion (Neuaufbau, UI-Hinweis) entscheidet die Audio-Engine.
 *
 * RT-AUDIT-P1-010: Große Daten (Samples, SFZ-Quellen) gehen nur per Transfer
 * an den Prozessor (`postMessage(msg, transfer)`), nie per strukturiertem
 * Klonen – das würde im EMPFANGENDEN Thread, also im Audio-Thread,
 * deserialisiert. Samples liegen im Prozessor in einem Pool mit IDs
 * (`loadSample` einmal, danach `assignSample`/`triggerSample`). Der Sink merkt
 * sich, welche IDs der AKTUELLE Prozessor kennt; ein neuer Knoten (connect,
 * Neuaufbau nach Fehler, Layout-Wechsel) beginnt mit leerem Pool.
 *
 * RT-AUDIT-P1-010 (Schritt 2): Kleine, häufige Steuerdaten (gain-db, pan,
 * mute, master-gain, synth-trigger, sample-trigger) laufen – wenn
 * `crossOriginIsolated` + SharedArrayBuffer verfügbar – über einen lock-freien
 * SPSC-Ring (`../live/controlRing.ts`) statt über postMessage. Ring voll →
 * Überlauf gezählt, Nachricht geht per postMessage. postMessage bleibt für
 * seltene, große Ladevorgänge und alles Übrige.
 */
import { parseSfz } from '../../instrument/sfzParser';
import type {ClubPlan} from '../../spatial/v2/clubPlanner';
import type {SpatialPcmShared} from '../../spatial/v2/spatialPcmTransport';
import type {SpatialVec2} from '../../spatial/v2/model';
import type { SfzRegion } from '../../instrument/sfzRegion';
import { V2_CHANNELS, type V2Channel } from '../V2StudioGraph';
import { StemCaptureRing, type StemCaptureData } from '../../capture/stemCaptureRing';
import { CONTROL_OP, ControlRing, sharedMemoryAvailable, type ControlOp } from '../live/controlRing';
import { METER_LAYOUT, isMainUnderrun, isSharedBuffer } from '../live/V2Meters';
import type { V2SinkMessage, V2SynthVoice } from '../live/V2SinkEngine';
import type { MonitorRoutingPlan } from '../monitorRouting';
import { v2OutputChannelCount } from '../V2OutputGraph';
import { WorkletIntegrityError, addVerifiedModule } from '../workletIntegrity';
import {
  DEFAULT_SATURATOR_OVERSAMPLING,
  normalizeOversamplingFactor,
  oversamplingLatencySamples,
  type OversamplingFactor,
} from '../../dsp/oversampling';
import type { V2SinkFaultInfo } from './sinkRecovery';

/** RT-AUDIT-P0-005: Messwerte aus dem SAB des Prozessors (Peak/True-Peak/RMS/Korrelation/LUFS/Xruns). */
export interface V2MeterValues {
  peakL: number;
  peakR: number;
  truePeakL: number;
  truePeakR: number;
  rmsL: number;
  rmsR: number;
  correlation: number;
  lufsM: number;
  lufsS: number;
  underrunsWorklet: number;
  underrunsMain: number;
  /** Spitzenwert-Hold (~20 ms) – für Peak-Anzeigen ohne Sample-Verlust. */
  peakHoldL: number;
  peakHoldR: number;
}
import type { InstrumentPitchDef } from '../../instrument/itSynthVoice';
import { EQ_BANDS, EQ_BAND_COUNT, EQ_DEFAULT_DESIGN, EQ_DEFAULT_SLOPE, sanitizeEqBandGains, sanitizeEqBandShapes, sanitizeEqChannelModes, sanitizeEqPreampDb, type EqBandType, type EqChannelMode } from '../../../../shared/eqBands';
import { sanitizeTimeSignature } from '../live/V2Metronome';
import { sanitizeTempoMap, tempoMapMessage, type TempoChange } from '../live/meter';
import { RUBBER_BAND_MAX_RATE } from '../live/keyLockStretcher';
import rubberBandWasmUrl from 'rubberband-wasm/dist/rubberband.wasm?url';

/**
 * F2 Key Lock: Rubber-Band-WASM einmal laden; der Prozessor übersetzt es im
 * Port-Handler. Bewusst Rohdaten statt `WebAssembly.Module`: Chromium kann ein Modul
 * im Worklet nicht lesen (`messageerror`), dort lief deshalb immer der WSOLA-Rückfall.
 * Fehler → `null`, der Prozessor bleibt beim WSOLA-Rückfall.
 */
let rubberBandBytes: Promise<ArrayBuffer | null> | null = null;
function loadRubberBand(): Promise<ArrayBuffer | null> {
  rubberBandBytes ??= (async () => {
    try {
      const res = await fetch(rubberBandWasmUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.arrayBuffer();
    } catch (e) {
      console.warn('[v2-sink] Rubber Band (Key Lock) nicht geladen – WSOLA bleibt aktiv:', e);
      return null;
    }
  })();
  return rubberBandBytes;
}

/** TODO 2.6 I2: Count-in-Meldung des Prozessors (Frames = hörbarer Frame). */
export interface CountInSinkEvent {
  state: 'beat' | 'done' | 'cancelled' | 'no-transport';
  /** Klicks inklusive des gemeldeten (beat); 0 bei done/cancelled. */
  remaining: number;
  beatsPerBar: number;
  frame: number;
  timeSec: number;
}

/** Stand eines frischen Prozessors (`V2Metronome`-Defaults). */
const METRONOME_DEFAULT_KEY = 'false|0.5|4/4';
const TEMPO_MAP_DEFAULT_KEY = '[]|';

/**
 * RT-AUDIT-P1-010-F1: kanonischer Schlüssel eines MonitorRoutingPlans für den
 * Dedupe-Vergleich (nur bei echter Änderung per postMessage senden).
 */
function monitorPlanKey(plan: MonitorRoutingPlan): string {
  const cue = plan.cueTracks as unknown as Record<string, number> | undefined;
  const cueKey = cue ? Object.keys(cue).sort().map((k) => `${k}=${cue[k]}`).join(',') : '';
  const hp = plan.headphoneCue ? `${plan.headphoneCue.mix}/${plan.headphoneCue.gain}` : '-';
  return `${plan.source}|${plan.mon}|${plan.soloTrack ?? ''}|${plan.mainMonitorGain}|${plan.cueGain}|${cueKey}|${hp}`;
}

/** TODO J5: freier Blockvorrat des Stem-Abgriffs (Sekunden je Kanal, alle acht gleichzeitig) – deckt Aussetzer des Main-Threads. */
const STEM_POOL_RESERVE_SECONDS = 4;
const V2_SINK_PROCESSOR_NAME = 'v2-sink-processor';
const V2_SINK_WORKLET_URL = '/worklets/v2SinkProcessor.js';

/**
 * RT-AUDIT-P1-010: Obergrenze für NICHT zugeordnete Samples im Pool des
 * Prozessors (Bytes). Zugeordnete Samples zählen mit, werden aber nie
 * verdrängt; darüber hinaus fliegen die am längsten unbenutzten zuerst raus.
 * Ein verdrängtes Sample wird bei erneutem Gebrauch einmal neu geladen.
 */
const V2_SAMPLE_POOL_BUDGET_BYTES = 128 * 1024 * 1024;
/** Präfix der IDs des Kompatibilitätswegs `setSampleBuffer` (nie wiederverwendet). */
const ANON_SAMPLE_PREFIX = 'anon:';

export interface V2LiveSinkOptions {
  /** RT-AUDIT-P0-007: Fehler-Callback (Prozessor tot oder Fehler im Worklet gefangen). */
  onFault?: (info: V2SinkFaultInfo) => void;
  /** RT-AUDIT-P1-010: Pool-Budget in Bytes (Default `V2_SAMPLE_POOL_BUDGET_BYTES`). */
  samplePoolBudgetBytes?: number;
  /**
   * RT-AUDIT-P1-010 (Schritt 2): Steuer-Ring im SharedArrayBuffer für kleine,
   * häufige Steuerdaten. Default: an, wenn `crossOriginIsolated` + SAB; sonst
   * (oder mit `false`) alles per postMessage.
   */
  controlRing?: boolean;
  /**
   * IDEA-2026-10-07-A-F1: exakter Transport-Start aus dem Prozessor (hörbarer
   * Frame des ersten Step 0 nach `startTransport`, Zeit = frame / sampleRate in
   * AudioContext-Sekunden). Main-Thread, nicht im Audio-Thread aufgerufen.
   */
  onTransportStarted?: (frame: number, timeSec: number) => void;
  /** TODO K1: Worklet-Watchdog hat eine Quelle in den Bypass gesetzt (einmal je Auslösung). */
  onWatchdogTrip?: (info: { channel: string; reason: WatchdogReason }) => void;
  /**
   * AUDIO-2026-11-06-002: Step-Impuls aus dem Prozessor (hörbarer Frame des
   * Steps, inkl. PDC-Lookahead). Träger für Step-Lampen und die dropMONK-Clock.
   * Wird nur für Meldungen der aktuellen Transportepoch aufgerufen.
   */
  onStep?: (info: V2StepInfo) => void;
}

/** AUDIO-2026-11-06-002: Ein Step-Impuls des Worklets (Main-Thread). */
export interface V2StepInfo {
  /** Step-Index im Pattern (0..stepCount-1). */
  step: number;
  /** Hörbarer AudioContext-Frame (inkl. PDC-Lookahead). */
  frame: number;
  /** `frame / sampleRate` in AudioContext-Sekunden. */
  timeSec: number;
  /** Dauer eines 16tel-Steps in Sekunden (für Drop-Quantisierung). */
  secondsPerStep: number;
  /** TODO J5: vom Muster ausgelöste Kanäle (Bit 0 = channel1); 0 = keiner. */
  triggered?: number;
  /** TODO J5: im `frame` enthaltene Main-Latenz (s); die Stems liegen davor. */
  latencySec?: number;
  /** Absolute 16tel-Position seit dem Transport-Start (Takt 1 = 0); -1 = unbekannt. */
  absStep?: number;
  /** Step eines Folgers: Muster der eigenen Quellen, kein eigener Transport. */
  follow?: boolean;
}

/** Der Ring zählt Frames in 32 Bit (Umlauf nach 12–24 h); ergänzt die volle Geräteuhr. */
const CURSOR_WRAP = 2 ** 32;
function unwrapTimestamp(block: PluginAudioBlock, now: number): PluginAudioBlock {
  const turns = Math.round((now - block.timestamp) * block.sampleRate / CURSOR_WRAP);
  return turns > 0 ? { ...block, timestamp: block.timestamp + turns * CURSOR_WRAP / block.sampleRate } : block;
}

export class V2LiveSink {
  private backendSourceRing: BackendMainSourceRing | null = null;
  /** Observes an existing source before the monitor graph, without changing its routing. */
  subscribeBackendMainSource(channel: V2Channel, callback: (block: PluginAudioBlock) => void, onError: (error: unknown) => void): () => void {
    if (!this.node || !this.context || !this.backendSourceRing) throw new Error('Backend Main source capture requires an active isolated V2 sink');
    const ring = this.backendSourceRing, context = this.context, rate = context.sampleRate;
    ring.enable(channel, true);
    let lastDrain = performance.now();
    const timer = setInterval(() => {
      // Diagnose: Abstand zur vorigen Leerung (Main-Thread-Stau) steht in jeder Fehlermeldung.
      const now = performance.now(), gapMs = Math.round(now - lastDrain); lastDrain = now;
      try {
        if (this.backendSourceRing !== ring) throw new Error('Backend Main source sink was replaced');
        for (let i = 0; i < 16; i++) { const block = ring.read(channel, rate); if (!block) break; callback(unwrapTimestamp(block, context.currentTime)); }
      } catch (error) {
        ring.enable(channel, false); clearInterval(timer);
        onError(error instanceof Error ? new Error(`${error.message} (drain gap ${gapMs} ms at ${rate} Hz)`, { cause: error }) : error);
      }
    }, 25);
    return () => { clearInterval(timer); ring.enable(channel, false); };
  }
  /**
   * TODO J5: kanalgetrennten Stem-Abgriff aller acht Kanäle scharfschalten.
   * Der Ring startet mit einer Reserve für alle Kanäle; weitere Poolstücke
   * legt der Main-Thread nach, solange aufgenommen wird (Speicher folgt den
   * klingenden Kanälen). `null` ohne aktiven Sink/SharedArrayBuffer.
   */
  armStemCapture(seconds: number): StemCaptureRing | null {
    if (!this.node || !this.context || !sharedMemoryAvailable()) return null;
    const rate = this.context.sampleRate;
    const reserveBlocks = V2_CHANNELS.length * STEM_POOL_RESERVE_SECONDS;
    const ring = StemCaptureRing.create(V2_CHANNELS.length, Math.ceil(Math.max(1, seconds) * rate), null, {
      blockFrames: Math.ceil(rate / 128) * 128, reserveBlocks, growBlocks: V2_CHANNELS.length,
    });
    if (!this.post({ type: 'stem-capture-ring', buffer: ring.buffer })) return null;
    this.endStemCapture();
    this.stemCaptureRing = ring;
    this.stemPoolTimer = setInterval(() => {
      for (let chunk = ring.growPool(reserveBlocks); chunk; chunk = ring.growPool(reserveBlocks)) {
        this.post({ type: 'stem-capture-chunk', buffer: chunk });
      }
    }, 250);
    return ring;
  }
  /** TODO J5: Abgriff beenden; liefert die ausgerichteten Kanäle (oder null). */
  stopStemCapture(): StemCaptureData | null {
    const ring = this.stemCaptureRing;
    if (!ring) return null;
    this.endStemCapture();
    this.post({ type: 'stem-capture-stop' });
    return ring.read();
  }
  private endStemCapture(): void {
    this.stemCaptureRing?.stop();
    this.stemCaptureRing = null;
    if (this.stemPoolTimer !== null) clearInterval(this.stemPoolTimer);
    this.stemPoolTimer = null;
  }
  private stemPoolTimer: ReturnType<typeof setInterval> | null = null;
  get stemCaptureArmed(): boolean { return this.stemCaptureRing !== null; }
  private stemCaptureRing: StemCaptureRing | null = null;
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  /** Incremented on every worklet replacement/disconnect, even with the same AudioContext. */
  private spatialSinkRevision = 0;
  getSpatialSinkRevision():number{return this.spatialSinkRevision;}
  private outputLayoutId = 'stereo';
  /** Optional LOCAL monitor post-insert entry, never a shared master or remote stream. */
  private localMonitorInsert: AudioNode | null = null;
  /** TODO G7: Ziel des privaten DJ-Kopfhörerausgangs (Worklet-Ausgang 1). */
  private cueOutputTarget: AudioNode | null = null;
  /** RT-AUDIT-P0-007: Fehler-Callback; kann jederzeit gesetzt werden. */
  onFault: ((info: V2SinkFaultInfo) => void) | null;
  /** IDEA-2026-10-07-A-F1: Transport-Start-Callback; kann jederzeit gesetzt werden. */
  onTransportStarted: ((frame: number, timeSec: number) => void) | null;
  onWatchdogTrip: ((info: { channel: string; reason: WatchdogReason }) => void) | null;
  /** AUDIO-2026-11-06-002: Step-Callback; kann jederzeit gesetzt werden. */
  onStep: ((info: V2StepInfo) => void) | null;
  /**
   * AUDIO-2026-11-06-002: Transportepoch des AKTUELLEN Laufs. `startTransport`
   * zaehlt sie hoch und schickt sie mit; `step`/`transport-started` eines
   * frueheren Laufs tragen eine kleinere Zahl und werden verworfen. Sie wird
   * nur bei einem frischen Prozessor (`connect`/`disconnect`) auf 0 gesetzt –
   * beim Stop NICHT, sonst koennten zwei Laeufe dieselbe Zahl tragen.
   */
  private transportEpoch = 0;
  /** Abmelde-Funktion der Fehler-Listener des aktuellen Knotens. */
  private detachFaultListeners: (() => void) | null = null;
  /**
   * RT-AUDIT-P1-010: IDs (→ Bytes), die der AKTUELLE Prozessor im Sample-Pool
   * hat. Einfüge-Reihenfolge = zuletzt benutzt am Ende (LRU für die Verdrängung).
   */
  private readonly pooledSamples = new Map<string, number>();
  private pooledBytes = 0;
  private readonly samplePoolBudgetBytes: number;
  /** RT-AUDIT-P1-010: Kanal → zugeordnete Sample-ID im aktuellen Prozessor. */
  private readonly channelSampleIds = new Map<V2Channel, string>();
  /** Zähler für anonyme IDs des Kompatibilitätswegs `setSampleBuffer`. */
  private anonSampleSerial = 0;
  /** RT-AUDIT-P1-010 (Schritt 2): Ring verwenden? (Feature-Detect im Konstruktor.) */
  private readonly useControlRing: boolean;
  /** Steuer-Ring des AKTUELLEN Prozessors (null = postMessage-Weg). */
  private ring: ControlRing | null = null;
  /** Erfolgreich gesendete Port-Nachrichten an den aktuellen Prozessor (Int32). */
  private portSeq = 0;

  /** RT-AUDIT-P0-005: Metering SharedArrayBuffer. */
  private meterSab: SharedArrayBuffer | null = null;
  private meterView: Float32Array | null = null;
  /** RT-AUDIT-P0-005: Timer der Main-Thread-Underrun-Messung (null = aus). */
  private underrunTimer: number | null = null;

  /**
   * RT-AUDIT-P1-010-F1: Dedupe-Cache für Mixer-Parameter. Der Terminal-Proxy
   * ruft vor JEDER Methode `syncV2FromV1()` auf; ohne Cache gingen dadurch pro
   * Trigger ~26 Nachrichten (Gain/Pan/Mute/Master/Monitor) an den Audio-Thread,
   * obwohl sich nichts geändert hat. Gleicher Wert → keine Nachricht.
   * Wird bei `connect()`/`disconnect()` geleert (frischer Prozessor).
   */
  private readonly lastGainDb = new Map<V2Channel, number>();
  private readonly lastPan = new Map<V2Channel, number>();
  /**
   * mixerMONK: DJ-Kanalfilter je Kanal. Bewusst KEIN Dedupe-Cache, sondern der
   * Sollzustand: ein frischer Prozessor (connect) bekommt alle Werte ≠ 0 nach.
   */
  private readonly channelFilters = new Map<V2Channel, number>();
  /** TODO 2.1: Sollzustand der FX-Sends (wie `channelFilters`, für frische Prozessoren). */
  private readonly channelSends = new Map<V2Channel, number>();
  /** mixerMONK: Sollzustand DJ-Kanal-EQ [low, mid, high] in dB (für frische Prozessoren). */
  private readonly channelEqs = new Map<V2Channel, [number, number, number]>();
  private sendMacro = 0;
  private spatialReturn: { active: boolean; spatialPan: number; spatialWidth: number; sourceSends: number[] } | null = null;
  /** TODO 3.5 (a)–(c): zuletzt gesetzte Backend-Main-Stufen (bei Neuverbindung erneut senden). */
  private sourceDsp: { active: boolean; dspParams: Record<string, unknown>; dspEpoch: string } | null = null;
  private macroFilter = 0;
  private deskMaster: number | null = null;
  private sendEffect: { active: boolean; sourceSends?: number[]; [key: string]: unknown } | null = null;
  private readonly lastMuted = new Map<V2Channel, boolean>();
  private lastMasterGain: number | null = null;
  private lastMonitorPlanKey: string | null = null;

  /** Last rendered left/right channel buffers (for metering). */
  private _lastLeftChannel: Float32Array = new Float32Array(0);
  private _lastRightChannel: Float32Array = new Float32Array(0);

  /** Last rendered left channel buffer (for metering). */
  get lastLeftChannel(): Float32Array {
    return this._lastLeftChannel;
  }

  /** Last rendered right channel buffer (for metering). */
  get lastRightChannel(): Float32Array {
    return this._lastRightChannel;
  }

  /** Letzte gesendeten Master-Parameter (für Neuaufbau-Transfer, RT-AUDIT-P0-007-F1). */
  /** TODO 2.4 A2: letzter gültiger Haupt-EQ-Stand (dB). */
  private lastMasterEqBands: number[] | null = null;
  private lastMasterEqPreampDb = 0;
  /** TODO 2.4 C2: Typ/Steilheit je Band (fehlend im Aufruf = bisheriger Stand). */
  private lastMasterEqTypes: EqBandType[] = EQ_BANDS.map((b) => b.type);
  private lastMasterEqSlopes: number[] = EQ_BANDS.map(() => EQ_DEFAULT_SLOPE);
  /** TODO 2.4 C3: Kanalmodus je Band (fehlend im Aufruf = bisheriger Stand). */
  private lastMasterEqChannels: EqChannelMode[] = EQ_BANDS.map(() => 'stereo');
  /** TODO 2.4 C4: Entwurf der Glocken im Monitor (wie Backend-Main eqMONK `design`). */
  private lastMasterEqDesign: 'rbj' | 'matched' = EQ_DEFAULT_DESIGN;
  private lastMasterDsp: [number, number, number, number, number] | null = null;
  /** DSP-P1-OVS-001: zuletzt gesetzter Oversampling-Faktor des DSP-Saettigers. */
  private lastMasterDspOversampling: OversamplingFactor | null = null;
  private lastMasterModMatrix: [boolean, number, number] | null = null;
  private lastMasterReverb: [boolean, number, number, number, number] | null = null;
  private lastMasterDynamics: [boolean, number, number, number] | null = null;
  private lastMasterMastering: [number, number, number, number] | null = null;
  private lastMasterLimiter: [boolean, unknown, number] | null = null;

  constructor(options: V2LiveSinkOptions = {}) {
    this.onFault = options.onFault ?? null;
    this.onTransportStarted = options.onTransportStarted ?? null;
    this.onWatchdogTrip = options.onWatchdogTrip ?? null;
    this.onStep = options.onStep ?? null;
    this.samplePoolBudgetBytes = Math.max(0, options.samplePoolBudgetBytes ?? V2_SAMPLE_POOL_BUDGET_BYTES);
    this.useControlRing = options.controlRing ?? sharedMemoryAvailable();
  }

  /** Context used by the live source worklet; null after disconnect. */
  getAudioContext():AudioContext|null{return this.context;}

  get isConnected(): boolean {
    return this.node !== null && this.context !== null;
  }

  /** Unique identifier for this sink instance. Combines context identity + revision. */
  getId(): string {
    const ctxId = this.context ? String(this.context) : 'null';
    return `${ctxId}-rev-${this.spatialSinkRevision}`;
  }

  /**
   * Installs a local post-monitor insert input (e.g. an already configured
   * binaural AudioWorklet effect). This method does NOT create an HRTF
   * renderer and must only be used when the input is a verified effect chain.
   * The existing V2 worklet renders the selected local monitor mix; MAIN
   * routing policy and monitor selection are not modified.
   *
   * Safe default: null = direct stereo output. Changes take effect only when
   * a V2 node is connected. Caller owns the inserted effect's output wiring
   * to the local headphone destination and its disposal.
   */
  setLocalMonitorInsert(input: AudioNode | null): boolean {
    if (input && this.context && input.context !== this.context) return false;
    if (this.node && this.context) {
      try {
        this.node.disconnect(this.localMonitorInsert ?? this.context.destination);
      } catch { /* already disconnected */ }
      try {
        this.node.connect(input ?? this.context.destination);
      } catch {
        // Never leave the local monitor silently disconnected on insert failure.
        try { this.node.connect(this.context.destination); } catch { /* device lost */ }
        this.localMonitorInsert = null;
        return false;
      }
    }
    this.localMonitorInsert = input;
    return true;
  }

  /**
   * TODO G7: privaten DJ-Kopfhörerausgang (Worklet-Ausgang 1) an ein Ziel im
   * selben AudioContext legen (z. B. MediaStreamDestination des gewählten
   * Geräts). `null` trennt. Ausgang 0 (Monitor/Main) wird nicht berührt.
   */
  setCueOutput(target: AudioNode | null): boolean {
    if (target && this.context && target.context !== this.context) return false;
    if (this.node && this.cueOutputTarget) {
      try { this.node.disconnect(this.cueOutputTarget, 1); } catch { /* bereits getrennt */ }
    }
    this.cueOutputTarget = null;
    if (!target) return true;
    if (!this.node) return false;
    try {
      this.node.connect(target, 1);
    } catch {
      return false;
    }
    this.cueOutputTarget = target;
    return true;
  }

  /** Anteile anderer Geräte am Main; jeder Abgriff von `connectExtra` bekommt sie dazu. */
  readonly mainExtras = new MainExtras();

  get hasCueOutput(): boolean { return this.cueOutputTarget !== null; }

  /** AUDIO-P0-002: Zusätzlichen Abgriff (z. B. MediaStreamDestination) am reinen Main (Ausgang 2) anbinden: ohne Vorhören, Klick und Hörpegel. */
  connectExtra(dest: AudioNode, except?: string): boolean {
    if (!this.node || !dest || typeof dest.connect !== 'function') return false;
    try {
      this.node.connect(dest, 2);
      this.mainExtras.addTap(dest, except);
      return true;
    } catch (e) {
      console.warn('[v2-sink] Zusatz-Abgriff fehlgeschlagen:', e);
      return false;
    }
  }

  /** AUDIO-P0-002: Zusatz-Abgriff trennen. */
  disconnectExtra(dest: AudioNode): void {
    if (!dest) return;
    this.mainExtras.removeTap(dest);
    if (!this.node) return;
    try { this.node.disconnect(dest, 2); } catch { /* bereits getrennt */ }
  }

  /**
   * Verbindet den V2-Sink mit der AudioContext-Destination.
   * Lädt das Worklet-Modul bei Bedarf nach (idempotent).
   */
  async connect(ctx: AudioContext | null | undefined): Promise<boolean> {
    if (!ctx || typeof ctx.audioWorklet?.addModule !== 'function') return false;
    if (this.node && this.context === ctx) return true;
    // Single-flight (2026-12-22): Zwei gleichzeitige Aufbauten (PLAY doppelt getippt,
    // Plugin an + PLAY) erzeugten zwei Prozessoren am Ausgang; der erste spielte
    // weiter und war für STOP unerreichbar.
    if (this.connecting && this.connecting.ctx === ctx) return this.connecting.done;
    const entry = { ctx, done: this.buildNode(ctx) };
    this.connecting = entry;
    try { return await entry.done; } finally { if (this.connecting === entry) this.connecting = null; }
  }

  /** Welcher Stretcher im aktuellen Prozessor für Key Lock bereitsteht. */
  keyLockEngine: 'wsola' | 'rubberband' = 'wsola';

  private connecting: { ctx: AudioContext; done: Promise<boolean> } | null = null;

  private async buildNode(ctx: AudioContext): Promise<boolean> {
    this.disconnect();
    try {
      await addVerifiedModule(ctx.audioWorklet, V2_SINK_WORKLET_URL);
    } catch (e) {
      // Ein manipulierter/veralteter Worklet darf nicht als „schon geladen" gelten.
      if (e instanceof WorkletIntegrityError) {
        console.error('[v2-sink]', e.message);
        return false;
      }
      console.warn(`[v2-sink] Worklet-Modul konnte nicht geladen werden (wird als bereits geladen behandelt):`, e);
    }

    // Aufbau für einen anderen Context lief parallel: nie einen Knoten verwaisen lassen.
    if (this.node) this.disconnect();
    try {
      const node = new AudioWorkletNode(ctx, V2_SINK_PROCESSOR_NAME, {
        numberOfInputs: 0,
        // TODO G7: Ausgang 1 = privater DJ-Kopfhörer (Stereo). Unverbunden
        // bleibt er still; Ausgang 0 (Monitor) ist davon unberührt.
        // Ausgang 2 = reiner Main für Mitschnitt und Mithörer.
        numberOfOutputs: 3,
        outputChannelCount: [Math.max(2, Math.min(24, v2OutputChannelCount(this.outputLayoutId))), 2, 2],
      });
      this.attachFaultListeners(node);
      // A stale insert from another AudioContext is never reattached.
      if (this.localMonitorInsert && this.localMonitorInsert.context !== ctx)
        this.localMonitorInsert = null;
      node.connect(this.localMonitorInsert ?? ctx.destination);
      if (this.cueOutputTarget && this.cueOutputTarget.context === ctx) {
        try { node.connect(this.cueOutputTarget, 1); } catch { this.cueOutputTarget = null; }
      } else this.cueOutputTarget = null;
      this.context = ctx;
      this.node = node;
      this.mainExtras.reattach(node);
      // TODO J5: ein neuer Prozessor kennt den alten Stem-Ring nicht – Aufnahme endet.
      this.stemCaptureRing?.stop();
      // RT-AUDIT-P1-010: neuer Prozessor = leerer Sample-Pool.
      this.resetSamplePool();
      this.portSeq = 0;
      if (sharedMemoryAvailable()) {
        this.backendSourceRing = new BackendMainSourceRing();
        this.post({ type: 'backend-source-ring', buffer: this.backendSourceRing.buffer });
      }
      this.ring = null;
      // AUDIO-2026-11-06-002: frischer Prozessor, frische Epoch-Zaehlung.
      this.transportEpoch = 0;
      this.post({ type: 'output-layout', layoutId: this.outputLayoutId });
      // TODO 2.6 I1/I3: Metronom-Stand in den frischen Prozessor – nur wenn er
      // vom Prozessor-Default (aus, 0,5, 4/4) abweicht.
      this.lastMetronomeKey = METRONOME_DEFAULT_KEY;
      this.setMetronome({});
      // TODO 2.6 I4: Tempo-Map ebenso (leer = Prozessor-Default, nichts gesendet).
      this.lastTempoMapKey = TEMPO_MAP_DEFAULT_KEY;
      this.setTempoMap(this.tempoMapState.map, this.tempoMapState.timeSignature);
      this.attachControlRing();
      // RT-AUDIT-P1-010-F1: frischer Prozessor → Dedupe-Cache leeren, damit der
      // nächste Sync (syncV2FromV1) wirklich alles einmal sendet.
      this.clearMixCache();
      // RT-AUDIT-P0-007-F1: Master-Kette nach Neuaufbau erneut anwenden.
      this.syncMasterChain();
      // AUDIO-2026-11-06-001: Instrument-Config + gehaltene Noten nachziehen –
      // der frische Prozessor hat keine Stimmen (Rebuild/Reconnect).
      this.syncInstrumentState();
      this.onSyntiReset?.();
      // mixerMONK: DJ-Kanalfilter-Sollzustand in den frischen Prozessor.
      for (const [channel, value] of this.channelFilters) {
        if (value !== 0) this.post({ type: 'channel-filter', channel, value });
      }
      for (const [channel, [low, mid, high]] of this.channelEqs) {
        if (low !== 0 || mid !== 0 || high !== 0) this.post({ type: 'channel-eq', channel, low, mid, high });
      }
      for (const [channel, value] of this.channelSends) {
        if (value !== 0) this.post({ type: 'channel-send', channel, value });
      }
      if (this.ownSources.length > 0) this.post({ type: 'own-sources', ownSources: [...this.ownSources] });
      if (this.sendMacro !== 0) this.post({ type: 'send-macro', value: this.sendMacro });
      if (this.sendEffect) this.post({ type: 'send-effect', ...this.sendEffect });
      if (this.spatialReturn) this.post({ type: 'spatial-return', ...this.spatialReturn });
      if (this.sourceDsp) this.post({ type: 'source-dsp', ...this.sourceDsp });
      if (this.macroFilter !== 0) this.post({ type: 'master-macro-filter', value: this.macroFilter });
      if (this.deskMaster !== null) this.post({ type: 'desk-master', value: this.deskMaster });
      this.keyLockEngine = 'wsola';
      // Über 64 kHz rechnet der Prozessor Key Lock mit WSOLA (`keyLockStretcher.ts`).
      if (ctx.sampleRate <= RUBBER_BAND_MAX_RATE) void loadRubberBand().then((wasm) => {
        if (wasm && this.node === node) this.post({ type: 'keylock-wasm', wasm });
      });
      return true;
    } catch (e) {
      console.warn('[v2-sink] V2-Live-Sink nicht verfügbar – V2 bleibt offline.', e);
      this.disconnect();
      return false;
    }
  }

  /** Connect the active V2 worklet to a local, source-aware spatial PCM SAB.
   * Call again after sink reconnect; no persistent shared state is retained.
   */
  async attachSpatialPcmTransport(shared:SpatialPcmShared,plan:ClubPlan):Promise<void>{
    const node=this.node,ctx=this.context;
    if(!node||!ctx||shared.sampleRate!==ctx.sampleRate||
      shared.channels!==plan.satellites.length)
      throw new Error('V2 source worklet disconnected or spatial PCM format mismatch');
    await new Promise<void>((resolve,reject)=>{
      let settled=false;
      const cleanup=()=>{
        clearTimeout(timeout);
        node.port.removeEventListener('message',onMessage);
      };
      const onMessage=(event:MessageEvent)=>{
        if(event.data?.type==='spatial-pcm-ready'&&event.data.channels===shared.channels){
          if(settled)return;settled=true;cleanup();
          if(this.node!==node){reject(new Error('V2 source worklet replaced during handshake'));return;}
          resolve();
        }else if(event.data?.type==='spatial-pcm-error'){
          if(settled)return;settled=true;cleanup();
          reject(new Error(String(event.data.reason)));
        }
      };
      const timeout=setTimeout(()=>{
        if(settled)return;settled=true;cleanup();
        if(this.node===node)node.port.postMessage({type:'spatial-pcm-disable'});
        reject(new Error('V2 spatial PCM source readiness timeout'));
      },3000);
      node.port.addEventListener('message',onMessage);
      try{node.port.postMessage({type:'spatial-pcm-transport',shared,spatialPlan:plan} satisfies V2SinkMessage);}
      catch(e){settled=true;cleanup();reject(e instanceof Error?e:new Error(String(e)));}
    });
  }
  setSpatialTrackPosition(channel:V2Channel,position:SpatialVec2):boolean{
    if(!this.node)return false;
    this.node.port.postMessage({type:'spatial-track-position',channel,position});
    return true;
  }
  /**
   * Demo-Bahn sample-genau im Worklet. `startAudioSec` = Demo-Start auf der
   * AudioContext-Uhr (aus Serverzeit umgerechnet). `null` beendet die Demo.
   */
  setSpatialDemoMotion(channel:V2Channel,demo:DemoMotionState|null,room:DemoRoom|null,startAudioSec=0):boolean{
    if(!this.node)return false;
    this.node.port.postMessage({type:'spatial-demo',channel,demo,demoRoom:room,demoStartAudioSec:startAudioSec});
    return true;
  }
  /** Raumplan im Quell-Worklet tauschen (gleiche Satellitenzahl wie der Transport). */
  setSpatialPlan(plan:ClubPlan):boolean{
    if(!this.node)return false;
    this.node.port.postMessage({type:'spatial-plan',spatialPlan:plan} satisfies V2SinkMessage);
    return true;
  }
  /** Mute/Solo je Busskanal (0..1, Rampe im Worklet). */
  setSpatialChannelGains(gains:readonly number[]):boolean{
    if(!this.node)return false;
    this.node.port.postMessage({type:'spatial-channel-gains',spatialGains:[...gains]} satisfies V2SinkMessage);
    return true;
  }
  detachSpatialPcmTransport():void{
    this.node?.port.postMessage({type:'spatial-pcm-disable'});
  }

  /** Phase 4: Ausgabe-Layout setzen (stereo/2.1/N.x). Wirkt live erst nach Reconnect. */
  setOutputLayout(layoutId: string): boolean {
    const next = layoutId || 'stereo';
    // Unverändert → nichts tun. Vorher baute jeder Aufruf (jedes Einschalten eines Plugins)
    // den Prozessor neu auf: Musik riss ab, Quellen fielen aus dem Backend-Main.
    if (this.isConnected && next === this.outputLayoutId) return true;
    this.outputLayoutId = next;
    if (this.isConnected && this.context) {
      // Preserve the AudioContext BEFORE disconnect() clears this.context.
      // Otherwise connect(null) silently fails and layout changes kill audio.
      const ctx = this.context;
      this.disconnect();
      void this.connect(ctx); // async reconnect; connect() handles failures
      return true;
    }
    return false;
  }

  getOutputLayout(): string {
    return this.outputLayoutId;
  }

  /** Trennt den Sink von der Destination (idempotent). */
  disconnect(): void {
    ++this.spatialSinkRevision;
    this.detachFaultListeners?.();
    this.detachFaultListeners = null;
    if (this.node) {
      try {
        this.node.port.postMessage({ type: 'test-tone', active: false } satisfies V2SinkMessage);
      } catch { /* Port nicht verfügbar */ }
      try {
        this.node.disconnect();
      } catch { /* bereits getrennt */ }
    }
    this.node = null;
    this.backendSourceRing = null;
    this.endStemCapture();
    this.context = null;
    this.ring = null;
    // AUDIO-2026-11-06-002: der Prozessor (und seine Epoch-Zaehlung) ist weg.
    this.transportEpoch = 0;
    this.resetSamplePool();
    // RT-AUDIT-P1-010-F1: Dedupe-Cache leeren (nächster connect sendet alles).
    this.clearMixCache();
  }

  /** Startet den hörbaren V2-Testton (channel1 → kompletter V2-Graph → Output). */
  startTestTone(freq = 440, amplitude = 0.2): boolean {
    return this.post({ type: 'test-tone', active: true, freq, amplitude });
  }

  /** Stoppt den V2-Testton. */
  stopTestTone(): boolean {
    return this.post({ type: 'test-tone', active: false });
  }

  /** Setzt den Kanal-Gain in dB auf der V2-Graph-Instanz im Worklet. */
  setChannelGainDb(channel: V2Channel, db: number): boolean {
    // RT-AUDIT-P1-010-F1: unverändert → keine Nachricht (Dedupe).
    if (this.lastGainDb.get(channel) === db) return true;
    this.lastGainDb.set(channel, db);
    return this.pushControl(CONTROL_OP.GAIN_DB, channel, db) || this.post({ type: 'gain-db', channel, db });
  }

  /** Setzt das Stereo-Pan (-1..1) auf der V2-Graph-Instanz im Worklet. */
  setChannelPan(channel: V2Channel, pan: number): boolean {
    if (this.lastPan.get(channel) === pan) return true;
    this.lastPan.set(channel, pan);
    return this.pushControl(CONTROL_OP.PAN, channel, pan) || this.post({ type: 'pan', channel, pan });
  }

  /** mixerMONK: DJ-Kanalfilter (-1..1, Mitte = Bypass) im Worklet setzen. */
  setChannelFilter(channel: V2Channel, value: number): boolean {
    const v = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    if (this.channelFilters.get(channel) === v && this.node) return true;
    this.channelFilters.set(channel, v);
    return this.post({ type: 'channel-filter', channel, value: v });
  }

  /** mixerMONK: DJ-Kanal-EQ Hi/Mid/Low in dB (geklemmt −26…+6, 0 = Bypass) im Worklet setzen. */
  setChannelEq(channel: V2Channel, low: number, mid: number, high: number): boolean {
    const v: [number, number, number] = [deskEqDb(low), deskEqDb(mid), deskEqDb(high)];
    const prev = this.channelEqs.get(channel);
    if (prev && prev[0] === v[0] && prev[1] === v[1] && prev[2] === v[2] && this.node) return true;
    this.channelEqs.set(channel, v);
    return this.post({ type: 'channel-eq', channel, low: v[0], mid: v[1], high: v[2] });
  }

  /** Aktueller Sollwert des DJ-Kanal-EQ [low, mid, high] in dB. */
  getChannelEq(channel: V2Channel): [number, number, number] {
    return this.channelEqs.get(channel) ?? [0, 0, 0];
  }

  /** Aktueller Sollwert des DJ-Kanalfilters (0 = Bypass). */
  getChannelFilter(channel: V2Channel): number {
    return this.channelFilters.get(channel) ?? 0;
  }

  /** Setzt den Master-Gain (linear, 0..2) auf der V2-Graph-Instanz im Worklet. */
  setMasterGain(value: number): boolean {
    if (this.lastMasterGain === value) return true;
    this.lastMasterGain = value;
    return this.pushControl(CONTROL_OP.MASTER_GAIN, null, value) || this.post({ type: 'master-gain', value });
  }

  // -------------------------------------------------------------------------
  // itSynth (RT-AUDIT-P0-006)
  // -------------------------------------------------------------------------

  /**
   * AUDIO-2026-11-06-001: Instrument-Zustand überlebt einen Sink-Verlust.
   * `post()` liefert ohne Knoten `false`; ohne diesen Spiegel wäre die Note
   * still weg. Config + gehaltene Noten werden in `connect()` nachgeliefert
   * (deckt Reconnect UND den Rebuild nach Prozessor-Absturz ab).
   */
  private lastItConfig: InstrumentPitchDef | null = null;
  /** Gehaltene itSynth-Noten in Anschlagsreihenfolge (Note → Velocity). */
  private readonly heldItNotes = new Map<string, { note: number | string; velocity: number }>();

  /** Configure itSynth instrument. */
  itConfig(def: InstrumentPitchDef): boolean {
    this.lastItConfig = def;
    return this.post({ type: 'it-config', def });
  }

  /** Trigger a note on the itSynth instrument. */
  itNoteOn(note: number | string, velocity = 1): boolean {
    this.heldItNotes.set(String(note), { note, velocity });
    return this.post({ type: 'it-note-on', note, velocity });
  }

  /** Release a note on the itSynth instrument. */
  itNoteOff(note?: number | string, fast = false): boolean {
    if (note === undefined) this.heldItNotes.clear();
    else this.heldItNotes.delete(String(note));
    return this.post({ type: 'it-note-off', note, fast });
  }

  /** Release all notes on the itSynth instrument. */
  itAllNotesOff(): boolean {
    this.heldItNotes.clear();
    return this.post({ type: 'it-all-off' });
  }

  /**
   * Nach einem frischen Prozessor: Instrument-Config und gehaltene Noten
   * erneut senden. Reihenfolge zwingend Config → Noten, sonst konfiguriert die
   * erste Note den falschen Patch.
   */
  private syncInstrumentState(): void {
    if (this.lastItConfig && !this.post({ type: 'it-config', def: this.lastItConfig })) return;
    for (const held of this.heldItNotes.values()) {
      this.post({ type: 'it-note-on', note: held.note, velocity: held.velocity });
    }
  }

  /** Automate itSynth parameter. */
  itAutomate(param: string, value: number, rampTimeSec = 0.02): boolean {
    return this.post({ type: 'it-automate', param, value, rampTime: rampTimeSec });
  }

  /** Get the number of active voices in the itSynth bank. */
  itGetActiveVoices(): number {
    // The V2SinkEngine's itSynth is not exposed, we could send a message to get it
    // For now return 0 as we don't have direct access
    return 0;
  }

  // -------------------------------------------------------------------------
  // AUDIO-P0-004: Master-Processing (EQ/DSP/FX/Dynamics/Mastering)
  // -------------------------------------------------------------------------

  /**
   * TODO 2.4 A2: Haupt-EQ mit allen 12 SSOT-Bändern (Gains in dB). Falsche Länge
   * oder nicht-finite Werte werden verworfen, Gains auf ±24 dB geklemmt. Der
   * Stand wird beim Neuaufbau der Master-Kette wieder eingespielt.
   */
  setMasterEqBands(
    gains: ArrayLike<number>,
    preampDb?: number,
    types?: ArrayLike<unknown> | null,
    slopes?: ArrayLike<unknown> | null,
    channels?: ArrayLike<unknown> | null,
    design?: 'rbj' | 'matched',
  ): boolean {
    const next = new Array<number>(EQ_BAND_COUNT);
    if (!sanitizeEqBandGains(gains, next)) return false;
    // TODO 2.4 C2: Typ/Steilheit je Band; fehlen beide, bleibt der bisherige Stand.
    if (types != null || slopes != null) {
      const nextTypes = this.lastMasterEqTypes.slice();
      const nextSlopes = this.lastMasterEqSlopes.slice();
      if (!sanitizeEqBandShapes(types ?? null, slopes ?? null, nextTypes, nextSlopes)) return false;
      this.lastMasterEqTypes = nextTypes;
      this.lastMasterEqSlopes = nextSlopes;
    }
    if (channels != null) {
      const nextChannels = this.lastMasterEqChannels.slice();
      if (!sanitizeEqChannelModes(channels, nextChannels)) return false;
      this.lastMasterEqChannels = nextChannels;
    }
    this.lastMasterEqBands = next;
    if (design === 'matched' || design === 'rbj') this.lastMasterEqDesign = design;
    // TODO 2.4 B3: Vorpegel; fehlend = bisheriger Stand.
    if (preampDb !== undefined) this.lastMasterEqPreampDb = sanitizeEqPreampDb(preampDb);
    return this.post({
      type: 'master-eq-bands', gains: next.slice(), preampDb: this.lastMasterEqPreampDb,
      types: this.lastMasterEqTypes.slice(), slopes: this.lastMasterEqSlopes.slice(),
      channels: this.lastMasterEqChannels.slice(), design: this.lastMasterEqDesign,
    });
  }

  /**
   * TODO 2.4 C1: Vergleichs-Pegel (dB, ±12) und Delta-Solo des Haupt-EQ –
   * nur lokaler Monitor, flüchtig (wird nicht in `syncMasterChain` gemerkt,
   * nach Neuaufbau ist der Vergleich aus).
   */
  setMasterEqCompare(gainDb: number, deltaSolo: boolean): boolean {
    const g = Number.isFinite(gainDb) ? Math.max(-12, Math.min(12, gainDb)) : 0;
    return this.post({ type: 'master-eq-compare', compareGainDb: g, deltaSolo: deltaSolo === true });
  }

  /**
   * TODO J6: A/B des masterMONK – nur lokaler Monitor, flüchtig (nicht in
   * `syncMasterChain` gemerkt; nach Neuaufbau spielt wieder B ohne Ausgleich).
   */
  setMasterCompare(bypass: boolean, gainDb: number): boolean {
    const g = Number.isFinite(gainDb) ? Math.max(-12, Math.min(12, gainDb)) : 0;
    return this.post({ type: 'master-compare', compareBypass: bypass === true, compareGainDb: g });
  }

  /** Ein Band (SSOT-Index 0…11) setzen; die übrigen behalten ihren letzten Stand. */
  setMasterEqBand(index: number, gainDb: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= EQ_BAND_COUNT) return false;
    const next = this.lastMasterEqBands ? this.lastMasterEqBands.slice() : new Array<number>(EQ_BAND_COUNT).fill(0);
    next[index] = gainDb;
    return this.setMasterEqBands(next);
  }

  /** Master-DSP: dynamisches Lowpass + Drive, plus Master-Hochpass (Hz, ≤ 20 = aus). */
  setMasterDsp(cutoff: number, resonance: number, depth: number, drive: number, highpassHz?: number): boolean {
    // Ohne Angabe bleibt der zuletzt gesetzte Hochpass (DSP-Rack ändert ihn nicht).
    const highpass = highpassHz ?? this.lastMasterDsp?.[4] ?? 20;
    this.lastMasterDsp = [cutoff, resonance, depth, drive, highpass];
    return this.post({ type: 'master-dsp', cutoff, resonance, depth, drive, highpass });
  }

  /**
   * DSP-P1-OVS-001: Oversampling des Master-DSP-Saettigers (1 = aus, 2, 4).
   * Die Zusatzlatenz gleicht der Prozessor in Cue-PDC und Step-Stempel aus.
   */
  setMasterDspOversampling(factor: number): boolean {
    const f = normalizeOversamplingFactor(factor);
    this.lastMasterDspOversampling = f;
    return this.post({ type: 'master-dsp-oversampling', factor: f });
  }

  /** Aktueller Oversampling-Faktor des Master-DSP-Saettigers. */
  get masterDspOversampling(): OversamplingFactor {
    return this.lastMasterDspOversampling ?? DEFAULT_SATURATOR_OVERSAMPLING;
  }

  /**
   * DSP-P1-OVS-001: Zusatzlatenz des Master-DSP-Saettigers in Samples (Spiegel
   * des Prozessor-Zustands fuer die Latenzanzeige): nur bei Drive > 0.
   */
  get masterDspLatencySamples(): number {
    const drive = this.lastMasterDsp?.[3] ?? 0;
    return drive > 0 ? oversamplingLatencySamples(this.masterDspOversampling) : 0;
  }

  /** FEAT-P3-002: optionale Modulations-Matrix (LFO → Master-Gain). */
  setMasterModMatrix(enabled: boolean, rate: number, depth: number): boolean {
    this.lastMasterModMatrix = [enabled, rate, depth];
    return this.post({ type: 'master-mod-matrix', modEnabled: enabled, modRate: rate, modDepth: depth });
  }

  /** FEAT-P3-002: optionale HQ-Reverb (4-Leitungs-FDN) auf dem Master. */
  setMasterReverb(enabled: boolean, mix: number, decayS: number, damping: number, sizeScale = 1): boolean {
    this.lastMasterReverb = [enabled, mix, decayS, damping, sizeScale];
    return this.post({
      type: 'master-reverb',
      reverbEnabled: enabled,
      reverbMix: mix,
      reverbDecayS: decayS,
      reverbDamping: damping,
      reverbSizeScale: sizeScale,
    });
  }

  /** TODO 2.1: Pult-Send (0..1, post-fader) eines Kanals auf den FX-Send-Bus. */
  setChannelSend(channel: V2Channel, value: number): boolean {
    const v = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    if (this.channelSends.get(channel) === v && this.node) return true;
    this.channelSends.set(channel, v);
    return this.post({ type: 'channel-send', channel, value: v });
  }

  /** TODO 2.1: Makro 2 (0..1) skaliert nur die Pult-Sends (wie Backend-Main). */
  setSendMacro(value: number): boolean {
    const v = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    if (this.sendMacro === v && this.node) return true;
    this.sendMacro = v;
    return this.post({ type: 'send-macro', value: v });
  }

  /** TODO 3.5 Lücke 5: spatialMONK-Return wie Backend-Main (Stereo-Matrix pan/width). */
  setSpatialReturn(active: boolean, pan: number, width: number, sourceSends: number[]): boolean {
    this.spatialReturn = { active, spatialPan: pan, spatialWidth: width, sourceSends: [...sourceSends] };
    return this.post({ type: 'spatial-return', ...this.spatialReturn });
  }

  /** TODO 3.5 (a): dspMONK je Quelle wie Backend-Main (Session-Stand `monitorSourceDspState`). */
  setSourceDsp(active: boolean, params: Record<string, unknown>, epoch: string): boolean {
    this.sourceDsp = { active, dspParams: { ...params }, dspEpoch: epoch };
    return this.post({ type: 'source-dsp', ...this.sourceDsp });
  }

  /** TODO 3.5 (b): Makro 1 (−1..1) auf der Summe, Rechnung wie Backend-Main. */
  setMasterMacroFilter(value: number): boolean {
    const v = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    this.macroFilter = v;
    return this.post({ type: 'master-macro-filter', value: v });
  }

  /** TODO 3.5 (c): Pult-Master-Fader (Main-Pegel 0..1,5) in der Backend-Main-Stufe nachbilden. */
  setDeskMasterLevel(value: number): boolean {
    const v = Number.isFinite(value) ? Math.max(0, Math.min(1.5, value)) : 0;
    this.deskMaster = v;
    return this.post({ type: 'desk-master', value: v });
  }

  /** TODO 2.1: effectMONK auf dem Send-Bus (gleiche Parameter wie Backend-Main). */
  setSendEffect(active: boolean, params: Record<string, unknown>, sourceSends?: number[]): boolean {
    this.sendEffect = { ...params, active, ...(sourceSends ? { sourceSends: [...sourceSends] } : {}) };
    return this.post({ type: 'send-effect', ...this.sendEffect });
  }

  /** Master-FX: Reverb/Delay/Chorus-Mix. */
  setMasterFx(wet: number, feedback: number, rate: number, depth: number): boolean {
    return this.post({ type: 'master-fx', wet, feedback, rate, depth });
  }

  /** Master-Dynamics-Insert (Soft-Knee-Kompressor). */
  setMasterDynamics(enabled: boolean, threshold: number, ratio: number, makeup: number): boolean {
    this.lastMasterDynamics = [enabled, threshold, ratio, makeup];
    return this.post({ type: 'master-dynamics', enabled, threshold, ratio, makeup });
  }

  /** Master-Mastering (Kompression + Limiter). */
  setMasterMastering(threshold: number, ratio: number, makeup: number, ceiling: number): boolean {
    this.lastMasterMastering = [threshold, ratio, makeup, ceiling];
    return this.post({ type: 'master-mastering', threshold, ratio, makeup, ceiling });
  }

  /** TODO 3.5: Backend-Main-Limiter (masterMONK aktiv + `backendMain`-Settings) im Monitor. */
  setMasterLimiter(pluginActive: boolean, parameters: unknown, makeupDb = 0): boolean {
    this.lastMasterLimiter = [pluginActive, parameters, makeupDb];
    return this.post({ type: 'master-limiter', active: pluginActive, parameters, ...(makeupDb !== 0 ? { value: makeupDb } : {}) });
  }

  /**
   * RT-AUDIT-P0-007-F1: überträgt die komplette Master-Kette erneut an den
   * Prozessor. Nach `disconnect()` + `connect()` (Neuaufbau) gehen EQ/DSP/
   * ModMatrix/Reverb/Dynamics/Mastering sonst verloren – der Klang ändert sich
   * still. Diese Methode sendet die zuletzt gesetzten Parameter noch einmal.
   * Nur gesetzte Blöcke werden gesendet (null = nie gesetzt).
   */
  syncMasterChain(): void {
    if (this.lastMasterEqBands) this.setMasterEqBands(this.lastMasterEqBands);
    if (this.lastMasterDsp) this.setMasterDsp(...this.lastMasterDsp);
    if (this.lastMasterDspOversampling) this.setMasterDspOversampling(this.lastMasterDspOversampling);
    if (this.lastMasterModMatrix) this.setMasterModMatrix(...this.lastMasterModMatrix);
    if (this.lastMasterReverb) this.setMasterReverb(...this.lastMasterReverb);
    if (this.lastMasterDynamics) this.setMasterDynamics(...this.lastMasterDynamics);
    if (this.lastMasterMastering) this.setMasterMastering(...this.lastMasterMastering);
    if (this.lastMasterLimiter) this.setMasterLimiter(...this.lastMasterLimiter);
  }

  /** Setzt den Master-Sync-Zustand zurück (neuer Prozessor, leerer Zustand). */
  resetMasterState(): void {
    this.lastMasterEqBands = null;
    this.lastMasterEqPreampDb = 0;
    this.lastMasterEqTypes = EQ_BANDS.map((b) => b.type);
    this.lastMasterEqSlopes = EQ_BANDS.map(() => EQ_DEFAULT_SLOPE);
    this.lastMasterDsp = null;
    this.lastMasterDspOversampling = null;
    this.lastMasterModMatrix = null;
    this.lastMasterReverb = null;
    this.lastMasterDynamics = null;
    this.lastMasterMastering = null;
    this.lastMasterLimiter = null;
  }

  /**
   * RT-AUDIT-P1-010-F1: leert den Dedupe-Cache der Mixer-Parameter. Muss bei
   * jedem neuen Prozessor (connect) und beim Trennen (disconnect) laufen, sonst
   * würde der nächste Sync unveränderte Werte fälschlich überspringen.
   */
  private clearMixCache(): void {
    this.lastGainDb.clear();
    this.lastPan.clear();
    this.lastMuted.clear();
    this.lastMasterGain = null;
    this.lastMonitorPlanKey = null;
    this.lastTempoMapKey = TEMPO_MAP_DEFAULT_KEY;
  }

  /** TODO 2.6 I1/I3: lokaler Metronom-Stand (nur Arbeitsspeicher, nur dieser Sink). */
  private lastMetronomeKey: string = METRONOME_DEFAULT_KEY;
  private readonly metronomeState = { metronomeEnabled: false, metronomeVolume: 0.5, timeSignature: '4/4' };

  /**
   * TODO 2.6 I1/I3: Metronom an/aus, Lautstärke (0..1), Taktart. Der Klick
   * entsteht im Prozessor aus der Transport-Uhr und geht nur in den lokalen
   * Monitor-Ausgang dieses Geräts.
   */
  setMetronome(config: { enabled?: boolean; volume?: number; timeSignature?: string }): boolean {
    const st = this.metronomeState;
    if (typeof config.enabled === 'boolean') st.metronomeEnabled = config.enabled;
    if (typeof config.volume === 'number' && Number.isFinite(config.volume)) st.metronomeVolume = Math.max(0, Math.min(1, config.volume));
    if (typeof config.timeSignature === 'string') st.timeSignature = sanitizeTimeSignature(config.timeSignature);
    const key = `${st.metronomeEnabled}|${st.metronomeVolume}|${st.timeSignature}`;
    if (key === this.lastMetronomeKey) return true;
    const ok = this.post({ type: 'metronome', ...st });
    if (ok) this.lastMetronomeKey = key;
    return ok;
  }

  /** TODO 2.6 I4: zuletzt gesendete Tempo-Map ('[]|…' = keine, Prozessor-Default). */
  private lastTempoMapKey = TEMPO_MAP_DEFAULT_KEY;
  private readonly tempoMapState: { map: TempoChange[]; timeSignature: unknown } = { map: [], timeSignature: '4/4' };

  /**
   * TODO 2.6 I4: Tempo-Map (Session, `desk.tempoMap`) an den Prozessor. Leere
   * Map wird nur nach einer nicht-leeren gesendet (Prozessor-Default = leer).
   */
  setTempoMap(map: readonly TempoChange[] | null | undefined, timeSignature: unknown): boolean {
    const clean = sanitizeTempoMap(map ?? []);
    this.tempoMapState.map = clean;
    this.tempoMapState.timeSignature = timeSignature;
    const key = `${JSON.stringify(clean)}|${clean.length ? sanitizeTimeSignature(timeSignature) : ''}`;
    if (key === this.lastTempoMapKey) return true;
    const ok = this.post(tempoMapMessage(clean, timeSignature));
    if (ok) this.lastTempoMapKey = key;
    return ok;
  }

  /** TODO 2.6 I2: Empfänger der Count-in-Meldungen (eine laufende Anforderung). */
  private countInListener: ((ev: CountInSinkEvent) => void) | null = null;

  /**
   * TODO 2.6 I2: Vorzähler über `bars` Takte im lokalen Monitor. Der Prozessor
   * meldet jeden Schlag und die Eins des Aufnahmestarts (hörbarer Frame).
   * Läuft der lokale Transport nicht, kommt sofort `no-transport`.
   */
  startCountIn(bars: 1 | 2, listener: (ev: CountInSinkEvent) => void): boolean {
    this.countInListener = listener;
    const ok = this.post({ type: 'count-in', countInBars: bars });
    if (!ok) this.countInListener = null;
    return ok;
  }

  /** TODO 2.6 I2: laufenden Vorzähler abbrechen (Stopp während des Vorzählens). */
  cancelCountIn(): void {
    this.countInListener = null;
    this.post({ type: 'count-in', countInBars: 0 });
  }

  /** TODO J2: Empfänger der Punch-out-Marke (eine laufende Anforderung). */
  private frameMarkListener: ((frame: number) => void) | null = null;

  /**
   * TODO J2: Der Prozessor meldet einmal, sobald der hörbare Kontext-Frame
   * `frame` gerendert wird (Punch-out). false: Sink nicht bereit.
   */
  armFrameMark(frame: number, listener: (frame: number) => void): boolean {
    if (!Number.isFinite(frame) || frame < 0) return false;
    this.frameMarkListener = listener;
    const ok = this.post({ type: 'frame-mark', markFrame: frame });
    if (!ok) this.frameMarkListener = null;
    return ok;
  }

  cancelFrameMark(): void {
    if (!this.frameMarkListener) return;
    this.frameMarkListener = null;
    this.post({ type: 'frame-mark' });
  }

  /** Phase 4: Überträgt den lokalen MonitorRoutingPlan in den V2-Sink. */
  setMonitorRouting(plan: MonitorRoutingPlan): boolean {
    if (!plan) return false;
    // RT-AUDIT-P1-010-F1: unveränderter Plan → keine (teure) postMessage mehr.
    const key = monitorPlanKey(plan);
    if (this.lastMonitorPlanKey === key) return true;
    this.lastMonitorPlanKey = key;
    return this.post({ type: 'monitor-plan', plan });
  }

  /** Startet den sample-genauen V2-Transport (AudioWorklet-Step-Scheduler). */
  startTransport(config: { bpm?: number; swing?: number; gate?: number; stepCount?: 16 | 32 } = {}): boolean {
    // AUDIO-2026-11-06-002: jeder Start bekommt eine eigene Epoch. Sie wird
    // NICHT bei stop() zurueckgesetzt, damit zwei Laeufe nie dieselbe Zahl
    // tragen (eine verspaetete Meldung des alten Laufs wuerde sonst als frisch
    // durchgehen).
    this.transportEpoch += 1;
    return this.post({
      type: 'transport',
      playing: true,
      bpm: config.bpm,
      swing: config.swing,
      gate: config.gate,
      stepCount: config.stepCount,
      transportEpoch: this.transportEpoch,
    });
  }

  /** Stoppt den V2-Transport. */
  stopTransport(): boolean {
    return this.post({ type: 'transport', playing: false, transportEpoch: this.transportEpoch });
  }

  /** Aktualisiert laufende Transport-Parameter, ohne den Transport neu zu starten. */
  updateTransport(config: { bpm?: number; swing?: number; gate?: number; stepCount?: 16 | 32 } = {}): boolean {
    return this.post({
      type: 'transport',
      bpm: config.bpm,
      swing: config.swing,
      gate: config.gate,
      stepCount: config.stepCount,
      transportEpoch: this.transportEpoch,
    });
  }

  /**
   * TODO 2.6 I1: Nur-Lese-Folger der gemeinsamen Master-Clock (Nicht-Halter):
   * Metronom/Count-in folgen der Phase des Halters, keine Pattern-Auslösung.
   */
  private followEpoch = NaN;
  followTransport(msg: { playing: boolean; bpm: number; stepCount: 16 | 32; followPosition: number; sourcePosition?: number; followFrame: number; transportEpoch: number }): boolean {
    this.followEpoch = msg.playing ? msg.transportEpoch : NaN;
    return this.post({ type: 'follow-transport', ...msg });
  }

  /** Nachricht an den Klangerzeuger des syntisamplerMONK. `transfer`: große Daten, die dem Worklet übergeben werden. */
  postSynti(synti: SyntiMessage, transfer?: Transferable[]): boolean {
    return this.post({ type: 'synti', synti }, transfer);
  }

  /** drumsamplerMONK: Muster des Halters; seine Klänge bleiben im Sample-Speicher. */
  postDrumPattern(channel: V2Channel, drums: DrumPattern | null): boolean {
    this.drumSampleIds = new Set((drums ?? []).flatMap((hits) => hits.map((h) => h.id)));
    return this.post({ type: 'drum-pattern', channel, drums });
  }
  private drumSampleIds: ReadonlySet<string> = new Set();
  /** drumsamplerMONK: Schritt des Musters (absolute 16tel-Position). */
  onDrumStep: ((absStep: number) => void) | null = null;

  /** syntisamplerMONK: ein frischer Prozessor braucht den ganzen Stand noch einmal. */
  onSyntiReset: (() => void) | null = null;
  /** syntisamplerMONK: Schritt des Musters (absolute 16tel-Position). */
  onSyntiStep: ((absStep: number) => void) | null = null;

  /** Aktuelle Kontext-Frame-Position (für den Folger-Anker). */
  currentContextFrame(): number | null {
    return this.context ? this.context.currentTime * this.context.sampleRate : null;
  }

  /** AUDIO-2026-11-06-002: Epoch des aktuellen Laufs (0 = noch kein Start). */
  getTransportEpoch(): number {
    return this.transportEpoch;
  }

  /** Setzt ein Step-Pattern (boolean[]) für einen V2-Kanal im Worklet. */
  setPattern(channel: V2Channel, steps: boolean[]): boolean {
    if (!Array.isArray(steps) || (steps.length !== 16 && steps.length !== 32)) return false;
    return this.post({ type: 'pattern', channel, steps: [...steps] });
  }

  // -------------------------------------------------------------------------
  // RT-AUDIT-P1-010: Sample-Pool mit IDs + Transfer
  // -------------------------------------------------------------------------

  /**
   * Lädt ein Sample unter `id` in den Pool des Prozessors – per TRANSFER.
   *
   * EIGENTUM: `left`/`right` (genauer: ihre ArrayBuffer) gehen an den
   * Audio-Thread über und sind danach im Main-Thread abgekoppelt
   * (`byteLength === 0`). Nur Arrays übergeben, die der Aufrufer danach nicht
   * mehr braucht – insbesondere NIE `AudioBuffer.getChannelData()` (Ansicht auf
   * den Speicher des AudioBuffer; der wäre danach kaputt). Für AudioBuffer:
   * `copyAudioBufferChannels()` (copyFromChannel in neue Arrays).
   * Ein Array, das nur eine Ansicht auf einen größeren Puffer ist, wird vor dem
   * Senden auf seine eigene Länge kopiert (sonst ginge der ganze Fremdpuffer mit).
   *
   * Erneutes Laden derselben ID ersetzt die Daten (zugeordnete Kanäle übernehmen sie).
   */
  loadSample(id: string, left: Float32Array, right?: Float32Array | null, sourceRate = 48000): boolean {
    if (!id || !left || left.length === 0) return false;
    if (!this.isConnected) return false;
    const l = ownedArray(left);
    const r = right && right.length > 0 ? ownedArray(right) : null;
    const transfer: Transferable[] = [l.buffer as ArrayBuffer];
    if (r && r.buffer !== l.buffer) transfer.push(r.buffer as ArrayBuffer);
    const bytes = l.byteLength + (r ? r.byteLength : 0);
    if (!this.post({ type: 'sample-load', id, left: l, right: r, sourceRate }, transfer)) return false;
    this.forgetPooled(id);
    this.pooledSamples.set(id, bytes);
    this.pooledBytes += bytes;
    this.evictUnusedSamples(id); // das frisch geladene bleibt bis zur Zuordnung
    return true;
  }

  /** Kennt der AKTUELLE Prozessor die Sample-ID? (Neuer Knoten → false.) */
  hasPooledSample(id: string): boolean {
    return this.pooledSamples.has(id);
  }

  /** Belegte Bytes im Pool des aktuellen Prozessors (Diagnose/Tests). */
  get pooledSampleBytes(): number {
    return this.pooledBytes;
  }

  /** Sample-ID, die einem Kanal im aktuellen Prozessor zugeordnet ist. */
  assignedSample(channel: V2Channel): string | null {
    return this.channelSampleIds.get(channel) ?? null;
  }

  /**
   * Ordnet einem Kanal ein bereits geladenes Pool-Sample zu (kleine Nachricht,
   * keine Sample-Daten; bei unveränderter Zuordnung gar keine). Nicht mehr
   * zugeordnete Samples bleiben im Pool (schneller Rückwechsel, z. B. nach einer
   * Hörprobe auf dem Kanal), bis das Budget sie verdrängt.
   */
  assignSample(channel: V2Channel, id: string): boolean {
    const bytes = this.pooledSamples.get(id);
    if (bytes === undefined) return false;
    const previous = this.channelSampleIds.get(channel);
    if (previous === id) return true;
    if (!this.post({ type: 'sample-assign', channel, id })) return false;
    this.channelSampleIds.set(channel, id);
    // LRU: zuletzt zugeordnet → ans Ende.
    this.pooledSamples.delete(id);
    this.pooledSamples.set(id, bytes);
    if (previous !== undefined && previous.startsWith(ANON_SAMPLE_PREFIX)) {
      // Anonyme IDs (Kompatibilitätsweg) werden nie wieder benutzt → sofort frei.
      this.unloadIfUnused(previous);
    } else {
      this.evictUnusedSamples();
    }
    return true;
  }

  private ownSources: readonly V2Channel[] = [];
  /** Quellkanäle, die dieses Gerät liefert (gilt auch für einen neuen Prozessor). */
  setOwnSources(channels: readonly V2Channel[]): void {
    this.ownSources = [...channels];
    this.post({ type: 'own-sources', ownSources: [...channels] });
  }

  /** Mehrstimmiger Einzelklang aus dem Pool (Drum-Kit); lädt die Daten nur beim ersten Mal. */
  playOneShot(channel: V2Channel, id: string, data: () => Float32Array, sourceRate: number, velocity: number): boolean {
    if (!this.pooledSamples.has(id) && !this.loadSample(id, data(), null, sourceRate)) return false;
    return this.post({ type: 'one-shot', channel, id, velocity });
  }

  /** Nimmt das Sample vom Kanal (Titel wurde abgenommen); der Kanal nutzt wieder seine Synth-Quelle. */
  clearChannelSample(channel: V2Channel): boolean {
    this.channelSampleIds.delete(channel);
    return this.post({ type: 'sample-assign', channel, id: '' });
  }

  /**
   * Kompatibilitätsweg (frühere `sample-set`-Nachricht): kopiert die Arrays
   * (der Aufrufer behält seine), lädt sie unter einer neuen ID per Transfer und
   * ordnet sie dem Kanal zu. Sendet IMMER – für wiederholte Aufrufe mit
   * demselben Sample den zwischengespeicherten Weg (`V2SampleUploader`) nehmen.
   */
  setSampleBuffer(channel: V2Channel, left: Float32Array, right?: Float32Array | null, sourceRate = 48000): boolean {
    if (!left || left.length === 0) return false;
    if (!this.isConnected) return false;
    const id = `${ANON_SAMPLE_PREFIX}${++this.anonSampleSerial}`;
    if (!this.loadSample(id, left.slice(), right ? right.slice() : null, sourceRate)) return false;
    return this.assignSample(channel, id);
  }

  /** Triggert die Sample-Wiedergabe eines Kanals im V2-Sink. */
  triggerSample(channel: V2Channel, options: { loop?: boolean; rate?: number; offset?: number } = {}): boolean {
    // RT-AUDIT-P1-010 (Schritt 2): Trigger über den Steuer-Ring (Defaults wie im Prozessor).
    if (this.pushControl(CONTROL_OP.SAMPLE_TRIGGER, channel, options.rate ?? 1, options.offset ?? 0, options.loop ? 1 : 0)) {
      return true;
    }
    return this.post({
      type: 'sample-trigger',
      channel,
      loop: options.loop,
      rate: options.rate,
      offset: options.offset,
    });
  }

  /**
   * Sample-genauer SYNC-Trigger: postet startSample an den Worklet.
   * Der Worklet startet im nächsten Render-Block auf genau diesem Sample-Offset.
   * Geht bewusst über postMessage (nicht den Ring), damit startSample mit ankommt.
   */
  triggerSampleAt(channel: V2Channel, startSample: number, options: { loop?: boolean; rate?: number; offset?: number } = {}): boolean {
    return this.post({
      type: 'sample-trigger',
      channel,
      loop: options.loop ?? false,
      rate: options.rate ?? 1,
      offset: options.offset ?? 0,
      startSample: Math.max(0, Math.floor(startSample)),
    });
  }

  /**
   * dropMONK: Ton eines geladenen Titels ab Frame `at` ersetzen, in Portionen von ~85 ms, damit
   * kein Audioblock auf einen großen Kopiervorgang wartet. `false` = Titel nicht (mehr) geladen.
   */
  async patchSample(id: string, at: number, left: Float32Array, right: Float32Array | null): Promise<boolean> {
    const size = 4096;
    for (let i = 0; i < left.length; i += size) {
      if (!this.pooledSamples.has(id)) return false;
      const l = left.slice(i, i + size), r = right ? right.slice(i, i + size) : null;
      if (!this.post({ type: 'sample-patch', id, at: at + i, left: l, right: r }, r ? [l.buffer, r.buffer] : [l.buffer])) return false;
      // Höchstens 16 Portionen (~0,1 ms Kopierzeit) am Stück.
      if ((i / size) % 16 === 15) await new Promise((resolve) => setTimeout(resolve, 4));
    }
    return true;
  }

  /** Startet das Sample eines Kanals genau dann, wenn die Stimme eines anderen Kanals `position` (s) erreicht. */
  triggerSampleAligned(channel: V2Channel, options: { loop: boolean; alignTo: { channel: V2Channel; deck?: 0 | 1; position: number } | null }): boolean {
    return this.post({ type: 'sample-trigger', channel, loop: options.loop, ...(options.alignTo ? { alignTo: options.alignTo } : {}) });
  }

  /** Stoppt die Sample-Wiedergabe eines Kanals im V2-Sink. */
  stopSample(channel: V2Channel): boolean {
    return this.post({ type: 'sample-stop', channel });
  }

  /**
   * DJ-Deck: startet die Sample-Stimme eines Kanals ab `offset` (s) mit Rate
   * und optionalem Loop-Bereich (s). Bewusst über den Nachrichtenport statt
   * den Steuer-Ring, damit Start, `setSampleRate` und `setSampleLoop` in
   * Sendereihenfolge ankommen (Ring und Port haben keine gemeinsame Ordnung).
   */
  startDeckSample(channel: V2Channel, options: { offset: number; rate: number; loop: { start: number; end: number } | null; alignTo?: { channel: V2Channel; deck?: 0 | 1; position: number } }, deck?: 0 | 1): boolean {
    return this.post({
      type: 'sample-trigger',
      channel,
      offset: options.offset,
      rate: options.rate,
      loop: options.loop !== null,
      loopStart: options.loop?.start,
      loopEnd: options.loop?.end,
      ...(options.alignTo ? { alignTo: options.alignTo } : {}),
      ...(deck === undefined ? {} : { deck }),
    });
  }

  /** D1: stoppt die eigene Stimme eines Decks (Kanal-Stimme bleibt). */
  stopDeckSample(channel: V2Channel, deck: 0 | 1): boolean {
    return this.post({ type: 'sample-stop', channel, deck });
  }

  /** DJ-Deck: Rate der laufenden Sample-Stimme ändern (ohne Positionssprung). */
  setSampleRate(channel: V2Channel, rate: number, deck?: 0 | 1): boolean {
    return this.post({ type: 'sample-rate', channel, rate, ...(deck === undefined ? {} : { deck }) });
  }

  /** F2: Key Lock der Sample-Stimme (Tempo ohne Tonhöhe, WSOLA im Sink). */
  setSampleKeyLock(channel: V2Channel, keyLock: boolean, deck?: 0 | 1): boolean {
    return this.post({ type: 'sample-keylock', channel, keyLock, ...(deck === undefined ? {} : { deck }) });
  }

  /** DJ-Deck: Loop-Bereich (s) der Sample-Stimme setzen, `null` löst ihn. */
  setSampleLoop(channel: V2Channel, loop: { start: number; end: number } | null, deck?: 0 | 1): boolean {
    return this.post({ type: 'sample-loop', channel, loopStart: loop?.start, loopEnd: loop?.end, ...(deck === undefined ? {} : { deck }) });
  }

  /** Registriert eine Synth-/Step-Quelle für einen V2-Kanal. */
  setSynthSource(
    channel: V2Channel,
    freq: number,
    voice?: V2SynthVoice,
    opts: { amount?: number; modIndex?: number } = {},
  ): boolean {
    if (!Number.isFinite(freq) || freq <= 0) return false;
    this.synthSources.set(channel, { freq, voice });
    return this.post({ type: 'synth-source', channel, freq, voice, amount: opts.amount, modIndex: opts.modIndex });
  }
  private readonly synthSources = new Map<V2Channel, { freq: number; voice?: V2SynthVoice }>();

  /** TODO J5: Klang, den ein Muster-Step auf dem Kanal auslöst (`null` = Sample). */
  stepSource(channel: V2Channel, hasSample: boolean): { freq: number; voice?: V2SynthVoice } | null {
    if (hasSample) return null;
    return this.synthSources.get(channel) ?? null;
  }

  /** AUDIO-P0-001: Stummschaltung eines Kanals im V2-Sink. */
  setChannelMuted(channel: V2Channel, muted: boolean): boolean {
    // RT-AUDIT-P1-010-F1: unverändert → keine Nachricht (Dedupe).
    if (this.lastMuted.get(channel) === muted) return true;
    this.lastMuted.set(channel, muted);
    return this.pushControl(CONTROL_OP.MUTE, channel, muted ? 1 : 0) || this.post({ type: 'mute', channel, muted });
  }

  /** AUDIO-P0-003: Manueller Synth-Trigger (Pads/Instruments) auf einem Kanal. */
  synthTrigger(channel: V2Channel, velocity = 1): boolean {
    if (!Number.isFinite(velocity)) return false;
    return this.pushControl(CONTROL_OP.SYNTH_TRIGGER, channel, velocity)
      || this.post({ type: 'synth-trigger', channel, velocity });
  }

  /**
   * RT-AUDIT-P1-010: lädt eine im Main-Thread geparste Regionen-Tabelle als
   * V2-Quelle auf einen Kanal. Die Quellen gehen per TRANSFER an den
   * Audio-Thread und sind danach hier abgekoppelt – nur Arrays übergeben, die
   * der Aufrufer nicht mehr braucht (sonst vorher kopieren, s. `SfzBridge`).
   * Mehrere Einträge auf demselben Array werden nur einmal übertragen.
   */
  loadSfzRegions(channel: V2Channel, regions: SfzRegion[], sources: Record<string, Float32Array>): boolean {
    if (!Array.isArray(regions)) return false;
    if (!this.isConnected) return false;
    const sent: Record<string, Float32Array> = {};
    const owned = new Map<Float32Array, Float32Array>();
    const transfer: Transferable[] = [];
    for (const name of Object.keys(sources ?? {})) {
      const src = sources[name];
      if (!(src instanceof Float32Array)) continue;
      let arr = owned.get(src);
      if (!arr) {
        arr = ownedArray(src);
        owned.set(src, arr);
        const buf = arr.buffer as ArrayBuffer;
        if (!transfer.includes(buf)) transfer.push(buf);
      }
      sent[name] = arr;
    }
    return this.post({ type: 'sfz-regions', channel, regions, sources: sent }, transfer);
  }

  /**
   * Kompatibilitätsweg: SFZ-Text im MAIN-Thread parsen, Quellen kopieren (der
   * Aufrufer behält seine) und als Regionen-Tabelle per Transfer senden.
   */
  loadSfzBank(channel: V2Channel, sfzText: string, sources: Record<string, Float32Array>): boolean {
    if (!sfzText) return false;
    if (!this.isConnected) return false;
    return this.loadSfzRegions(channel, parseSfz(sfzText).regions, copySfzSources(sources));
  }

  /** SFZ-Note-On an die V2-Quelle des Kanals senden. */
  sfzNoteOn(channel: V2Channel, note: number, velocity = 100): boolean {
    if (!Number.isFinite(note)) return false;
    return this.post({ type: 'sfz-note-on', channel, note, velocity });
  }

  /** SFZ-Note-Off an die V2-Quelle des Kanals senden. */
  /** TODO K1: Watchdog-Bypass eines Kanals aufheben (nur explizite Nutzeraktion). */
  resetWatchdog(channel: string): boolean {
    return this.post({ type: 'watchdog-reset', channel: channel as V2Channel }); // auch Prozessor-IDs (eq/dsp/effect/master), Worklet prüft selbst
  }

  sfzNoteOff(channel: V2Channel, note: number): boolean {
    if (!Number.isFinite(note)) return false;
    return this.post({ type: 'sfz-note-off', channel, note });
  }

  /** MIDI-Ausdruck an die SFZ-Bank des Kanals (Pitchbend-Halbtöne, Gain 0..1; im Worklet geglättet). */
  sfzControl(channel: V2Channel, bendSemis: number, exprGain: number): boolean {
    if (!Number.isFinite(bendSemis) || !Number.isFinite(exprGain)) return false;
    return this.post({ type: 'sfz-control', channel, bendSemis, exprGain });
  }

  /**
   * RT-AUDIT-P0-007: `processorerror` und die Fehler-Meldungen des Prozessors
   * abonnieren. `onprocessorerror` wird auf dem frisch erzeugten Knoten gesetzt
   * (dort gibt es noch keinen anderen Handler). Der Port-Listener wird per
   * `addEventListener` angehängt statt `port.onmessage` zu überschreiben, damit
   * andere Abnehmer (step/cpu-stats) nicht verdrängt werden. Meldungen eines
   * bereits ersetzten Knotens werden ignoriert.
   */
  private attachFaultListeners(node: AudioWorkletNode): void {
    this.detachFaultListeners?.();
    this.detachFaultListeners = null;
    const onProcessorError = (ev: Event | undefined) => {
      if (this.node !== node) return;
      const message = (ev as ErrorEvent | undefined)?.message;
      this.emitFault({ kind: 'processorerror', message: message || 'AudioWorklet-Prozessor abgestürzt' });
    };
    const onPortMessage = (ev: MessageEvent) => {
      if (this.node !== node) return;
      const data = ev?.data as {
        type?: unknown; message?: unknown; count?: unknown; messageType?: unknown; sab?: unknown; values?: unknown;
        frame?: unknown; time?: unknown; step?: unknown; secondsPerStep?: unknown; triggered?: unknown; latency?: unknown; absStep?: unknown; follow?: unknown; epoch?: unknown;
      } | null | undefined;
      if (!data) return;
      // AUDIO-2026-11-06-002: Meldungen tragen die Epoch ihres Laufs. Fehlt sie
      // (aeltere Emitter), gilt Epoch 0 – das ist nur vor dem ersten Start
      // aktuell. Alles andere ist eine verspaetete Meldung (Stop+Start) und
      // wird verworfen, bevor ein Abnehmer sie sieht.
      const epoch = typeof data.epoch === 'number' && Number.isFinite(data.epoch) ? data.epoch : 0;
      if (data.type === 'step' || data.type === 'transport-started') {
        if (epoch !== (data.follow === true ? this.followEpoch : this.transportEpoch)) return;
      }
      // AUDIO-2026-11-06-002: Step-Impuls (UI-Lauflicht + dropMONK-Clock).
      // Vorher hatte diese Meldung keinen Empfaenger.
      if (data.type === 'step') {
        if (typeof data.step !== 'number' || !Number.isFinite(data.step)) return;
        if (typeof data.frame !== 'number' || !Number.isFinite(data.frame)) return;
        const frame = data.frame;
        const timeSec = typeof data.time === 'number' && Number.isFinite(data.time)
          ? data.time
          : frame / (this.context?.sampleRate || 48000);
        const secondsPerStep = typeof data.secondsPerStep === 'number' && Number.isFinite(data.secondsPerStep)
          ? data.secondsPerStep
          : 0;
        const triggered = typeof data.triggered === 'number' ? data.triggered : 0;
        const latencySec = typeof data.latency === 'number' && data.latency >= 0 ? data.latency : 0;
        try { this.onStep?.({ step: data.step, frame, timeSec, secondsPerStep, triggered, latencySec, absStep: typeof data.absStep === 'number' ? data.absStep : -1, ...(data.follow === true ? { follow: true } : {}) }); } catch (e) {
          console.warn('[v2-sink] Step-Callback fehlgeschlagen:', e);
        }
        return;
      }
      // IDEA-2026-10-07-A-F1: exakter Transport-Start (Capture-Raster).
      if (data.type === 'transport-started') {
        if (typeof data.frame === 'number' && Number.isFinite(data.frame)) {
          const timeSec = typeof data.time === 'number' && Number.isFinite(data.time)
            ? data.time
            : data.frame / (this.context?.sampleRate || 48000);
          try { this.onTransportStarted?.(data.frame, timeSec); } catch (e) {
            console.warn('[v2-sink] Transport-Start-Callback fehlgeschlagen:', e);
          }
        }
        return;
      }
      if (data.type === 'synti-step') {
        if (typeof data.absStep === 'number') this.onSyntiStep?.(data.absStep);
        return;
      }
      if (data.type === 'drum-step') {
        if (typeof data.absStep === 'number') this.onDrumStep?.(data.absStep);
        return;
      }
      // TODO J2: Punch-out-Marke erreicht.
      if (data.type === 'keylock-ready') { this.keyLockEngine = 'rubberband'; return; }
      if (data.type === 'frame-mark') {
        const listener = this.frameMarkListener;
        this.frameMarkListener = null;
        const f = (data as { frame?: unknown }).frame;
        if (listener && typeof f === 'number') {
          try { listener(f); } catch (e) { console.warn('[v2-sink] Frame-Marke-Callback fehlgeschlagen:', e); }
        }
        return;
      }
      // TODO 2.6 I2: Count-in-Schlag/-Start/-Abbruch an die laufende Anforderung.
      if (data.type === 'count-in') {
        const d = data as { state?: unknown; remaining?: unknown; beatsPerBar?: unknown; frame?: unknown; time?: unknown };
        const listener = this.countInListener;
        if (!listener) return;
        if (d.state !== 'beat' && d.state !== 'done' && d.state !== 'cancelled' && d.state !== 'no-transport') return;
        if ((d.state === 'beat' || d.state === 'done') && epoch !== this.transportEpoch) return;
        if (d.state !== 'beat') this.countInListener = null;
        try {
          listener({
            state: d.state,
            remaining: typeof d.remaining === 'number' ? d.remaining : 0,
            beatsPerBar: typeof d.beatsPerBar === 'number' ? d.beatsPerBar : 4,
            frame: typeof d.frame === 'number' ? d.frame : 0,
            timeSec: typeof d.time === 'number' ? d.time : 0,
          });
        } catch (e) {
          console.warn('[v2-sink] Count-in-Callback fehlgeschlagen:', e);
        }
        return;
      }
      // RT-AUDIT-P0-005: Mess-SAB vom Prozessor übernehmen (geteilt, nicht kopiert).
      if (data.type === 'meter-sab' && isSharedBuffer(data.sab)) {
        this.meterSab = data.sab;
        this.meterView = new Float32Array(data.sab);
        return;
      }
      // Browser ohne geteilten Speicher: Kopie statt Sicht. Den Main-Zähler führt weiter dieser Thread.
      if (data.type === 'meter-copy' && data.values instanceof Float32Array && data.values.length === METER_LAYOUT.COUNT) {
        const underrunsMain = this.meterView?.[METER_LAYOUT.UNDERRUNS_MAIN] ?? 0;
        const values = new Float32Array(data.values);
        values[METER_LAYOUT.UNDERRUNS_MAIN] = underrunsMain;
        this.meterView = values;
        return;
      }
      // TODO K1 (a): Zeitbudget je Master-Insert → perforMONK (nur Anzeige).
      if (data.type === 'stage-budget') { recordStageBudget(data); return; }
      // TODO K1: Watchdog-Auslösung (NaN/Dauer-Clipping) → Bypass-Meldung.
      if (data.type === 'watchdog-trip') {
        const d = data as { channel?: unknown; reason?: unknown };
        if (typeof d.channel !== 'string' || (d.reason !== 'nan' && d.reason !== 'clip')) return;
        try { this.onWatchdogTrip?.({ channel: d.channel, reason: d.reason }); } catch (e) {
          console.warn('[v2-sink] Watchdog-Callback fehlgeschlagen:', e);
        }
        return;
      }
      if (data.type !== 'render-error' && data.type !== 'message-error') return;
      this.emitFault({
        kind: data.type,
        message: typeof data.message === 'string' ? data.message : '',
        count: typeof data.count === 'number' ? data.count : undefined,
        messageType: typeof data.messageType === 'string' ? data.messageType : undefined,
      });
    };
    node.onprocessorerror = onProcessorError;
    const port = node.port as MessagePort | undefined;
    try {
      port?.addEventListener?.('message', onPortMessage);
      // Bei addEventListener startet der Port erst mit start() (onmessage täte das implizit).
      port?.start?.();
    } catch { /* Port nicht verfügbar */ }
    this.detachFaultListeners = () => {
      if (node.onprocessorerror === onProcessorError) node.onprocessorerror = null;
      try { port?.removeEventListener?.('message', onPortMessage); } catch { /* ignore */ }
    };
  }

  private emitFault(info: V2SinkFaultInfo): void {
    try {
      this.onFault?.(info);
    } catch (e) {
      console.warn('[v2-sink] Fehler-Callback fehlgeschlagen:', e);
    }
  }

  /**
   * RT-AUDIT-P0-005: letzte Messwerte aus dem SAB des Prozessors. `null`,
   * solange der Prozessor den SAB noch nicht übergeben hat (erster Block).
   */
  getMeterValues(): V2MeterValues | null {
    const v = this.meterView;
    if (!v) return null;
    return {
      peakL: v[METER_LAYOUT.PEAK_L],
      peakR: v[METER_LAYOUT.PEAK_R],
      truePeakL: v[METER_LAYOUT.TRUE_PEAK_L],
      truePeakR: v[METER_LAYOUT.TRUE_PEAK_R],
      rmsL: v[METER_LAYOUT.RMS_L],
      rmsR: v[METER_LAYOUT.RMS_R],
      correlation: v[METER_LAYOUT.CORRELATION],
      lufsM: v[METER_LAYOUT.LUFS_M],
      lufsS: v[METER_LAYOUT.LUFS_S],
      underrunsWorklet: v[METER_LAYOUT.UNDERRUNS_WORKLET],
      underrunsMain: v[METER_LAYOUT.UNDERRUNS_MAIN],
      peakHoldL: v[METER_LAYOUT.PEAK_HOLD_L],
      peakHoldR: v[METER_LAYOUT.PEAK_HOLD_R],
    };
  }

  /** RT-AUDIT-P0-005: Wellenform-Ring (linker Kanal, letzter Render-Block). */
  getWaveform(out: Float32Array): boolean {
    const v = this.meterView;
    if (!v || out.length === 0) return false;
    const n = Math.min(out.length, METER_LAYOUT.WAVEFORM_LEN);
    for (let i = 0; i < n; i++) out[i] = v[METER_LAYOUT.WAVEFORM_START + i];
    return true;
  }

  /**
   * RT-AUDIT-P0-005 (Schritt 3): Main-Thread-Underrun-Erkennung. Alle 250 ms
   * `getOutputTimestamp()` lesen und die verstrichene Wanduhr-Zeit gegen die
   * verstrichene Audio-Zeit stellen. Liegt die Wanduhr mehr als 1,5 Render-
   * Quanten voraus, hat der Audio-Thread eine Deadline verpasst → Zähler im SAB
   * (UNDERRUNS_MAIN) + `onUnderrun`-Callback. Gibt eine Stop-Funktion zurück.
   */
  startUnderrunWatch(onUnderrun?: (total: number) => void): () => void {
    if (this.underrunTimer !== null) return () => { /* bereits aktiv */ };
    const ctx = this.node?.context as (BaseAudioContext & { getOutputTimestamp?: () => AudioTimestamp }) | undefined;
    if (!ctx || typeof ctx.getOutputTimestamp !== 'function') return () => { /* nicht verfügbar */ };
    const blockMs = (128 / ctx.sampleRate) * 1000;
    let lastPerf = performance.now();
    let lastCtx = ctx.getOutputTimestamp?.().contextTime ?? ctx.currentTime;
    this.underrunTimer = window.setInterval(() => {
      const v = this.meterView;
      const ts = ctx.getOutputTimestamp?.();
      if (!v || !ts || typeof ts.contextTime !== 'number') return;
      const nowPerf = performance.now();
      const dPerf = nowPerf - lastPerf;
      const dCtx = (ts.contextTime - lastCtx) * 1000;
      lastPerf = nowPerf;
      lastCtx = ts.contextTime;
      // > 1,5 Quanten Rückstand der Audio-Zeit gegen die Wanduhr = Dropout.
      if (isMainUnderrun(dPerf, dCtx, blockMs)) {
        v[METER_LAYOUT.UNDERRUNS_MAIN] += 1;
        onUnderrun?.(v[METER_LAYOUT.UNDERRUNS_MAIN]);
      }
    }, 250);
    return () => this.stopUnderrunWatch();
  }

  /** RT-AUDIT-P0-005: beendet die Main-Thread-Underrun-Messung. */
  stopUnderrunWatch(): void {
    if (this.underrunTimer !== null) {
      window.clearInterval(this.underrunTimer);
      this.underrunTimer = null;
    }
  }

  /** RT-AUDIT-P1-010 (Schritt 2): Zustand des Steuer-Rings (Diagnose/Tests). */
  get controlRingStats(): { active: boolean; overflow: number; pending: number } {
    const ring = this.ring;
    return { active: ring !== null, overflow: ring?.overflowCount ?? 0, pending: ring?.size ?? 0 };
  }

  /**
   * RT-AUDIT-P1-010 (Schritt 2): legt für den frisch erzeugten Prozessor einen
   * Steuer-Ring an und meldet ihn per Port (SharedArrayBuffer werden geteilt).
   * Ohne SAB/crossOriginIsolated bleibt alles beim postMessage-Weg.
   */
  private attachControlRing(): void {
    if (!this.useControlRing) return;
    try {
      const ring = ControlRing.create();
      if (this.post({ type: 'control-ring', ring: ring.buffers })) this.ring = ring;
    } catch (e) {
      console.warn('[v2-sink] Steuer-Ring nicht verfügbar – postMessage-Weg.', e);
      this.ring = null;
    }
  }

  /**
   * Schreibt eine kleine Steuer-Nachricht in den Ring. `false` = kein Ring,
   * unbekannter Kanal oder Ring voll (Überlauf gezählt) → der Aufrufer sendet
   * per postMessage. Die aktuelle Port-Sequenz ordnet den Datensatz HINTER alle
   * bisher gesendeten Port-Nachrichten ein.
   */
  private pushControl(op: ControlOp, channel: V2Channel | null, a: number, b = 0, c = 0): boolean {
    const ring = this.ring;
    if (ring === null || !this.isConnected) return false;
    const idx = channel === null ? 0 : V2_CHANNELS.indexOf(channel);
    if (idx < 0) return false;
    return ring.push(op, idx, this.portSeq, a, b, c);
  }

  /** RT-AUDIT-P1-010: Pool-Buchführung zurücksetzen (neuer/kein Prozessor). */
  private resetSamplePool(): void {
    this.pooledSamples.clear();
    this.pooledBytes = 0;
    this.channelSampleIds.clear();
  }

  private isSampleAssigned(id: string): boolean {
    if (this.drumSampleIds.has(id)) return true;
    for (const used of this.channelSampleIds.values()) if (used === id) return true;
    return false;
  }

  private forgetPooled(id: string): void {
    const bytes = this.pooledSamples.get(id);
    if (bytes === undefined) return;
    this.pooledSamples.delete(id);
    this.pooledBytes -= bytes;
  }

  /** Gibt ein Pool-Sample frei, wenn kein Kanal es mehr nutzt. */
  private unloadIfUnused(id: string): void {
    if (!this.pooledSamples.has(id) || this.isSampleAssigned(id)) return;
    if (this.post({ type: 'sample-unload', id })) this.forgetPooled(id);
  }

  /** Verdrängt nicht zugeordnete Samples (älteste zuerst), bis das Budget passt. */
  private evictUnusedSamples(keep?: string): void {
    if (this.pooledBytes <= this.samplePoolBudgetBytes) return;
    for (const id of [...this.pooledSamples.keys()]) {
      if (this.pooledBytes <= this.samplePoolBudgetBytes) return;
      if (id !== keep) this.unloadIfUnused(id);
    }
  }

  /**
   * Sendet eine Nachricht an den Prozessor. `transfer` (RT-AUDIT-P1-010):
   * ArrayBuffer, die übertragen statt geklont werden – nur für große, danach
   * im Main-Thread nicht mehr benötigte Daten.
   */
  private post(message: V2SinkMessage | { type: 'backend-source-ring' | 'stem-capture-ring' | 'stem-capture-chunk'; buffer: SharedArrayBuffer } | { type: 'stem-capture-stop' }, transfer?: Transferable[]): boolean {
    if (!this.node || typeof this.node.port?.postMessage !== 'function') return false;
    try {
      if (transfer && transfer.length > 0) this.node.port.postMessage(message, transfer);
      else this.node.port.postMessage(message);
      // RT-AUDIT-P1-010 (Schritt 2): der Prozessor zählt jede Port-Nachricht identisch.
      this.portSeq = (this.portSeq + 1) | 0;
      return true;
    } catch (e) {
      console.warn('[v2-sink] Port-Nachricht fehlgeschlagen:', e);
      return false;
    }
  }
}

/**
 * RT-AUDIT-P1-010: liefert ein Array mit EIGENEM, exakt passendem ArrayBuffer.
 * Ist `arr` nur eine Ansicht (Offset ≠ 0 oder kürzer als der Puffer), wird
 * kopiert – ein Transfer gäbe sonst den ganzen fremden Puffer ab. Geteilter
 * Speicher (SharedArrayBuffer) ist nicht übertragbar und wird ebenfalls kopiert.
 */
function ownedArray(arr: Float32Array): Float32Array {
  const buf = arr.buffer;
  const shared = typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer;
  if (!shared && arr.byteOffset === 0 && arr.byteLength === buf.byteLength) return arr;
  return arr.slice();
}

/** Kopiert eine SFZ-Quellen-Map (dasselbe Array unter mehreren Namen → eine Kopie). */
export function copySfzSources(sources: Record<string, Float32Array>): Record<string, Float32Array> {
  const out: Record<string, Float32Array> = {};
  const copies = new Map<Float32Array, Float32Array>();
  for (const name of Object.keys(sources ?? {})) {
    const src = sources[name];
    if (!(src instanceof Float32Array)) continue;
    let copy = copies.get(src);
    if (!copy) {
      copy = src.slice();
      copies.set(src, copy);
    }
    out[name] = copy;
  }
  return out;
}

/**
 * RT-AUDIT-P1-010: Kanäle eines AudioBuffer in NEUE Float32Arrays kopieren
 * (`copyFromChannel`). `getChannelData()` liefert eine Ansicht auf den Speicher
 * des AudioBuffer, die nicht übertragen werden darf (der AudioBuffer wäre
 * danach kaputt). Die Kopien gehören dem Aufrufer und dürfen an
 * `V2LiveSink.loadSample` übertragen werden.
 */
export function copyAudioBufferChannels(buffer: AudioBuffer): { left: Float32Array; right: Float32Array | null } {
  const copy = (ch: number): Float32Array => {
    const out = new Float32Array(buffer.length);
    if (typeof buffer.copyFromChannel === 'function') buffer.copyFromChannel(out, ch);
    else out.set(buffer.getChannelData(ch));
    return out;
  };
  return { left: copy(0), right: buffer.numberOfChannels > 1 ? copy(1) : null };
}
