import { decodeTitle, fetchTitleData } from '../core/audio/titleSource';
import { setAudioSession } from '../core/platform/audioSession';
import { keepAwake, wakeAudio } from '../core/platform/audioWake';
import * as Tone from '../core/audio/compat/nativeAudioKit';
import { startRenderLoadProbe, type RenderLoadContext } from '../core/audio/renderLoadProbe';
import type { StemCaptureData } from '../core/capture/stemCaptureRing';
import { BUILD_UP_FX, BUILD_UP_REVERB, fxMacroWet } from '../core/mixer/macroCurves';
import { createSeededRandom} from './random';
import { storageGet } from './storage';

/**
 * AUDIO-P1-012: Liest die gespeicherten Audio-Settings (sampleRate, latencyHint)
 * aus dem localStorage und gibt sie an `Tone.setContextOptions()` weiter.
 * Muss vor der Erzeugung des ersten AudioContexts aufgerufen werden,
 * da sampleRate/latencyHint nach der Erzeugung unveränderlich sind.
 *
 * Die Einstellungen stammen aus `audiomonastry_audio_settings` (SettingsDialog).
 * Die Funktion ist idempotent: sie setzt nur, wenn der Context noch nicht
 * existiert — ein Aufruf nach der Initialisierung wird still ignoriert.
 */
export function applyAudioContextSettings(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = storageGet('audiomonastry_audio_settings');
    if (!raw) return false;
    const parsed = JSON.parse(raw) as {
      sampleRate?: number;
      bufferHint?: string;
    };
    const options: AudioContextOptions = {};
    if (Number.isFinite(parsed.sampleRate) && (parsed.sampleRate as number) > 0) {
      options.sampleRate = parsed.sampleRate as number;
    }
    if (parsed.bufferHint === 'balanced' || parsed.bufferHint === 'playback') {
      options.latencyHint = parsed.bufferHint as AudioContextLatencyCategory;
    } else if (parsed.bufferHint === 'interactive') {
      options.latencyHint = 'interactive';
    }
    return Tone.configureContext(options);
  } catch {
    return false;
  }
}

import { TrackType, MUSIC_SCALES } from '../types';


/**
 * UI-2026-11-06-003: gespeicherter lokaler Kopfhörer-/Monitorpegel aus
 * `audiomonastry_audio_settings` (SettingsDialog). `1` = voller Pegel, wenn
 * nichts gespeichert ist oder der Wert unbrauchbar ist – ein defekter
 * Eintrag darf den Hörweg nicht stumm schalten.
 */
export function readStoredLocalMonitorGain(): number {
  if (typeof window === 'undefined') return 1;
  try {
    const raw = storageGet('audiomonastry_audio_settings');
    if (!raw) return 1;
    const parsed = JSON.parse(raw) as { monitorGain?: unknown };
    const v = parsed.monitorGain;
    return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
  } catch {
    return 1;
  }
}


import type { SpatialSetup } from './spatialMath';
import { InstrumentNoteBridge, instrumentPatches, toPitchDef as toPitchDefImpl } from '../audio/instrumentNoteBridge';
import { DRUM_KITS, getDrumKit, getDrumSound, DrumSoundPreset } from '../data/drumKits';
import type { InstrumentDefinition } from '../core/instrument/types';
import type { InstrumentPitchDef } from '../core/instrument/itSynthVoice';
import { ClockSync } from './ClockSync';
import { PhaseLockedLoop } from './PhaseLockedLoop';
import { masterClock } from '../core/clock/MonastryMasterClock';
import { AudioGraphState, isAudioGraphState } from './audioGraphSerialization';
import { initialPlaybackMode, resolvePlaybackMode, type AudioPlaybackMode } from './v2FeatureFlags';
import { GraphStateBridge } from '../core/audio/GraphStateBridge';
import { workletGraphRuntime, type WorkletSpec, type WorkletChainResult } from '../core/audio/WorkletGraphRuntime';
import { registerReferenceWorkletSpecs } from '../core/audio/workletSpecs';

import { ensureAudioWorkletsLoaded } from '../core/audio/worklets/loadAudioWorklets';
import {
  createItSynthWorkletNode as _createItSynthWorkletNode,
} from '../core/audio/worklets/workletInitializers';
import { SpatialScene } from '../core/spatial/SpatialScene';
import { SourceExtractionPipeline, type AudioSourceInput } from '../core/spatial/SourceExtractionPipeline';
import { GraphPlaybackEngine } from '../core/audio/compat/GraphPlaybackEngine';
import { SOURCE_CHANNEL } from '../plugins/sourceChannels';
import { RENDER_SAMPLE_RATE, renderPresetSamples, type RenderParams } from '../audio/sampleAudioRender';
import { V2StudioGraph, V2_CHANNELS, type V2Channel } from '../core/audio/V2StudioGraph';
import { roleVoiceFor, syncV2Mix, syncV2Patterns, syncV2Voices } from '../audio/v2SyncMirror';
import { MonitorRoutingState } from '../audio/monitorRoutingFacade';
import { MasterStreamTap } from '../audio/masterStreamTap';
import { SfzBridge } from '../audio/sfzBridge';
import { V2SampleUploader } from '../audio/v2SampleUploader';
import { resampleSincToRate } from '../core/audio/sampleResample';
import type { V2StepInfo, V2MeterValues } from '../core/audio/backends/V2LiveSink';
import { beatWorkerBridge } from '../audio/beat/beatWorkerBridge';
import type { BeatGridInfo } from '../audio/beat/beatGridModel';
import { MusicBufferCache } from '../audio/musicBufferCache';
import { SamplePreview, type AudioPlayerLike } from '../audio/samplePreview';
import { SpatialBus } from '../audio/spatialBus';
import { ChannelStripState } from '../audio/channelStripState';
import { SequencerState } from '../audio/sequencerState';
import {
  applyGraphState as _applyGraphState,
  readGraphState,
  type GraphStateSink,
  type GraphStateSource,
} from '../audio/graphStateIO';
import { V2LiveSink } from '../core/audio/backends/V2LiveSink';
import type { WatchdogReason } from '../core/audio/live/workletWatchdog';
import { masteringLookaheadSamples } from '../core/dsp/masteringDynamics';
import { SinkRecoveryController, type SinkRecoveryStatus } from '../core/audio/backends/sinkRecovery';
import { EventCaptureLog, freqToMidi, sequenceNoteCode, type CaptureMidiEvent } from '../core/capture/eventCaptureLog';
import type { FrameTakeSource } from '../core/capture/frameTake';
import { AudioCaptureTap } from '../core/capture/audioCapture';
import { buildCaptureResult, mergeCaptureBar, type CaptureResult } from '../core/capture/captureSession';
import type { CaptureBar } from '../core/capture/quantizeCapture';
import { publishLocalPatterns } from '../core/capture/capturePatternMirror';
import type { SessionPatterns } from '../core/capture/captureRelay';
import { validateRouting } from './routingValidator';
import { validatePreset } from './presetValidator';
import { AdaptiveLatencyController, type LatencyProfile } from './adaptiveLatency';
import { telemetry } from './telemetry';
import { AudioIdleDetector } from './idleDetection';
import {
  type MonitorRoutingPlan, type MonitorSource, type MonitorUser,
} from '../core/audio/monitorRouting';
import { OfflineBounceEngine, type BounceResult } from '../audio/bounce/OfflineBounceEngine';
import { startDeviceTestTone } from '../audio/deviceTestTone';
import { renderDrumBuffer as renderDrumBufferImpl } from '../audio/drumRender';
import { WorkletParamBridge, type DynamicsParams } from '../audio/workletParamBridge';
import { defaultOptionalDspPreset } from '../core/dsp/dspPresets';
import type { V2SynthVoice } from '../core/audio/live/V2SinkEngine';
import { decideContextRecovery, PLAY_INTENT_AFTER_USER_STOP } from '../core/audio/live/contextRecovery';
import { pluginAudioChannels } from '../core/audio/pluginChannelMap';
import { checkRoutingConnection, routingTrackToChannel } from '../core/audio/routing/routingConfig';
import { AutomationCoalescer } from '../core/audio/state/automationCoalescer';
import { exportV2SessionState, parseV2SessionState, type V2SessionGraphState } from '../core/session/v2SessionState';
import type { IAudioNode } from '../core/audio/types';
import { EQ_BANDS, sanitizeEqPreampDb } from '../../shared/eqBands';
import { barsDurationFrom, nextBarsBoundary, secondsToSixteenth, sixteenthToSeconds, tempoAtSeconds, tempoSegments, type TempoSegment } from '../core/audio/live/meter';
import { buildFollowMessage, reanchorSharedClock, sharedClockPosition, type SharedClockMeter, type SharedClockState } from '../core/audio/live/sharedTransportClock';

/**
 * TODO 2.6 I4: Tempo-Map + Taktart der Session für die gemeinsame Phase. Die
 * UI (MetronomeControl) setzt den Leser; ohne ihn konstantes Tempo. Keine
 * statische Abhängigkeit der Engine vom Session-Stand.
 */
let clockMeterReader: (() => SharedClockMeter) | null = null;
export function setProjectClockMeterReader(reader: (() => SharedClockMeter) | null): void { clockMeterReader = reader; }
function projectClockMeter(): SharedClockMeter | undefined {
  return clockMeterReader?.() ?? undefined;
}
import { mainClickAlign, type ClickAlignment } from '../core/audio/live/followClickAlign';
import { DeckPlayer, createDeckPlayers, type DeckVoice } from '../core/mixer/deckPlayer';
import { registerAnalysisBusyProbe } from './analysisThrottle';

export { pluginAudioChannels };

/**
 * P0-2: Kanal-Zuordnung der Audio-einspeisenden Plugins (PluginAudioRouter-Kern).
 * Implementierung jetzt in `src/core/audio/pluginChannelMap.ts` (Tone-frei).
 */

/** Pegel der Vorhör-Töne: Rechteck/Sägezahn reichen bis Vollaussteuerung. */
const SYNTH_PREVIEW_GAIN = 0.5;
/** Busse für die Hörprobe: Quellen ohne Step-Muster zuerst. */
const PREVIEW_TRACKS: readonly TrackType[] = ['channel8', 'channel7', 'channel2', 'channel6', 'channel1', 'channel5'];

class AudioEngine {
  public initialized = false;
  private backendMainSourceChannels = new Set<TrackType>();
  /** Source-only capability, installed and revoked by the authority-fenced Main adapter. */
  public setBackendMainSourceAuthority(channel: TrackType, active: boolean): void {
    if (active) this.backendMainSourceChannels.add(channel); else this.backendMainSourceChannels.delete(channel);
  }
  /** Engine-seitiges Coalescing für hochfrequente Worklet-Automation. */
  private automationCoalescer = new AutomationCoalescer((key, payload) => this.worklets.flushAutomation(key, payload), 16);
  private clockSync = new ClockSync();

  private async ensureInitialized() {
    if (!this.initialized) {
        await this.init();
    }
  }

  private pll = new PhaseLockedLoop();

  // Audio Nodes
  private masterBuses: Record<string, Tone.Volume> = {};
  private masterVolume!: Tone.Volume;
  private dspNode!: AudioWorkletNode;
  private eqNode!: AudioWorkletNode;
  private masteringNode!: AudioWorkletNode;
  /**
   * RT-AUDIT-P0-005: Der frühere `analyzerNode` (Dropout-Erkennung über
   * currentFrame-Lücken) und `lufsNode` (Int32-LUFS-SAB) waren NIE an den
   * Sink-Ausgang angeschlossen – beide Anzeigen standen auf Konstanten. Ihre
   * Aufgabe übernimmt jetzt das Mess-SAB des V2-Sinks (`v2LiveSink.getMeterValues`,
   * write im AudioWorklet). Die Knoten entfallen ersatzlos.
   */
  public sharedWaveformBuffer!: Float32Array;
  /** Stoppt die Render-Last-Messung (perforMONK); null, wenn keine läuft. */
  private stopRenderLoadProbe: (() => void) | null = null;

  public onWaveformUpdate: (data: Float32Array) => void = () => {};
  public onLufsChange: (value: number) => void = () => {};
  /** Wird bei Context-Suspend/Resume (Autoplay, OS-Sleep, Device-Wechsel) gerufen. */
  public onStateChange: (state: string) => void = () => {};
  private wasPlayingBeforeSuspend = false;
  public lastDeviceError: string | null = null;
  public getLufsValue(): number {
      // RT-AUDIT-P0-005: LUFS kommt jetzt aus dem Mess-SAB des V2-Sinks
      // (Short-term, 3 s) – nicht mehr aus dem nie angeschlossenen lufsNode.
      const v = this.v2LiveSink.getMeterValues();
      return v ? v.lufsS : 0;
  }

  /** RT-AUDIT-P0-005: aktuelle Messwerte des Sinks (Peak/True-Peak/RMS/Korrelation/LUFS/Xruns). */
  public readMeterValues(): V2MeterValues | null {
      return this.v2LiveSink.getMeterValues();
  }

  /**
   * RT-AUDIT-P0-005: Wellenform-Ring (letzter Render-Block des linken Kanals)
   * aus dem Sink in `sharedWaveformBuffer`. `true`, wenn Daten vorlagen.
   */
  public readWaveform(): boolean {
      return this.v2LiveSink.getWaveform(this.sharedWaveformBuffer);
  }

  private ctx!: AudioContext;

  // AUDIO-P1-002 (Rest C): N-Kanal-Spatial-Bus (2/4.0/6/8/10/12/14/16/18.x) in
  // eigener Fassade – Kontext/Quelle/Ziel/Output-Gain und das Kanal-Pan werden
  // hereingereicht, der Spatial-Zustand liegt in `SpatialBus`.
  private readonly spatial = new SpatialBus({
    getContext: () => (this.ctx as AudioContext | undefined) ?? null,
    getMasterOut: () => (this.masterStreamTap ?? this.masterVolume) as unknown as AudioNode | null,
    // Legacy Stereo->Ring niemals unbemerkt direkt auf das Device routen.
    // Der dedizierte Spatial-Main benötigt zuerst verifizierte Hardware-Outputs.
    getDestination: () => null,
    getOutputGain: () => this.outputGain,
    setChannelPan: (track, pan) => this.setChannelPan(track, pan),
  });
  // Spatial darf Mixer-Signale nur KOPIEREN. Eigene Tap-Ziele, keine
  // Umschaltung der GLOBAL_MASTER-Verbindung.
  private readonly spatialTapTargets = new Map<TrackType, AudioNode>();
  /** Deck-Player für DJ-Decks (links/rechts) – unabhängige Abspielköpfe. */
  private readonly deckPlayers = createDeckPlayers();
  /**
   * Kanal, dem jedes Deck folgt (bindDeck), und das Sample, das es gerade
   * spielt (`null`, solange der Kanal noch nichts geladen hat).
   */
  private readonly deckBindings: Record<'L' | 'R', { track: TrackType; buffer: AudioBuffer | null } | null> = { L: null, R: null };
  // PDC: Die Masterkette verzögert das Signal um ihren echten Lookahead.
  // Monitor-/Cue-Pfade werden um denselben Betrag verzögert, damit Cue und
  // Main-Mix phasenrichtig sind. Quelle ist `masteringLookaheadSamples()`
  // (src/core/dsp/masteringDynamics.ts) – hier stand früher eine ungenutzte
  // Konstante PDC_MASTERING_LOOKAHEAD_SEC (RT-AUDIT-P0-004-F3).
  /** Nativer PDC-Delay für den lokalen Cue-Pfad (Mastering-Lookahead). */
  private cuePdcDelay: DelayNode | null = null;
  // Finaler Ausgangs-Gain (zwischen mainMonitorGain und Destination) für
  // de-klickte Spatial-Mode-Wechsel (SEPARATION blendet den Stereo-Master
  // weich aus) und als einziger Quellknoten des 2.1-Splitters.
  private outputGain: GainNode | null = null;
  // P0-6: Lokaler MAIN-Abhörpegel VOR outputGain, damit er in 2.0 UND 2.1
  // wirkt. Der Master-Stream (Abgriff an masterStreamTap) bleibt unverändert.
  private mainMonitorGain: GainNode | null = null;
  /** Post-Mastering-Abgriff für den Master-Stream (SFU/Recording), pre-local-monitor. */
  private masterStreamTap: GainNode | null = null;
  // AUDIO-P1-002: Master-Stream-Tap + Visual-Analyser in eigener Fassade.
  private readonly masterTap = new MasterStreamTap({
    getContext: () => (this.ctx as AudioContext | undefined) ?? null,
    getSink: () => this.v2LiveSink,
    getLegacyTap: () => this.masterStreamTap,
  });

  // IDEA-2026-10-07-A Capture: Eingabe-Log (16 Takte) + 60-s-Audio-Abgriff am V2-Ausgang.
  public readonly captureLog = new EventCaptureLog();
  private readonly captureTap = new AudioCaptureTap({
    getContext: () => (this.ctx as AudioContext | undefined) ?? null,
    getSink: () => this.v2LiveSink,
  });
  /**
   * IDEA-2026-10-07-A-F1: Transport-Start für das Capture-Raster in
   * AudioContext-Sekunden = EXAKTER Worklet-Frame (hörbarer Frame des ersten
   * Step 0, `transport-started` aus dem v2SinkProcessor) / sampleRate.
   * `null`, solange der Transport steht oder der erste Step noch nicht kam.
   */
  private captureTransportStartSec: number | null = null;
  /** TODO 2.6 I4: Takt 1 (hörbarer Frame des ersten Step 0) in Kontext-Sekunden, sonst null. */
  public get transportStartSeconds(): number | null { return this.captureTransportStartSec; }
  /** Worklet-Frame des Transport-Starts (Anzeige/Tests), sonst null. */
  private captureTransportStartFrame: number | null = null;

  /** IDEA-2026-10-07-A-F1: Main-Thread-Callback des V2-Sinks (nicht im Audio-Thread). */
  private onV2TransportStarted(frame: number, timeSec: number): void {
    // Verspätete Meldung nach stop() verwerfen. Die eigentliche Absicherung
    // gegen einen alten Lauf nach Stop+Start ist die Transportepoch im Sink
    // (AUDIO-2026-11-06-002): er reicht nur Meldungen der aktuellen Epoch weiter.
    if (!this.isPlaying) return;
    this.captureTransportStartFrame = frame;
    this.captureTransportStartSec = timeSec;
    // TODO 2.6 I1: Halter veröffentlicht die hörbare Eins als Anker in Serverzeit.
    const ctxNow = this.ctx?.currentTime;
    if (typeof ctxNow === 'number') {
      this.publishSharedClock(true, true, this.sharedClockServerNow() + (timeSec - ctxNow) * 1000);
    }
  }

  // ---- TODO 2.6 I1/I2: gemeinsame Transport-Phase (Halter schreibt, andere folgen) ----
  private sharedClockBridge: { publish: (state: SharedClockState) => void; serverOffsetMs: () => number } | null = null;
  private sharedClock: SharedClockState | null = null;
  private sharedClockEpoch = 0;
  private followedClock: SharedClockState | null = null;

  /** Verbindung zum Session-Stand (`mixer`/`clock`) und zur Offset-Schätzung. */
  public setSharedClockBridge(bridge: { publish: (state: SharedClockState) => void; serverOffsetMs: () => number } | null): void {
    this.sharedClockBridge = bridge;
  }

  private sharedClockServerNow(): number {
    return performance.now() + (this.sharedClockBridge?.serverOffsetMs() ?? 0);
  }

  private publishSharedClock(playing: boolean, restart: boolean, serverNowMs = this.sharedClockServerNow()): void {
    if (!this.sharedClockBridge || !this.monitor.isMainHolderActive()) return;
    if (restart) this.sharedClockEpoch += 1;
    this.sharedClock = reanchorSharedClock(this.sharedClock, {
      playing, bpm: Tone.Transport.bpm.value, stepCount: this.stepCount === 32 ? 32 : 16,
      serverNowMs, epoch: this.sharedClockEpoch, restart,
    }, projectClockMeter());
    try { this.sharedClockBridge.publish(this.sharedClock); } catch { /* Session nicht verbunden */ }
  }

  /**
   * TODO 2.6 I1/I2: Nicht-Halter folgen nur lesend der gemeinsamen Phase
   * (Metronom + Count-in im lokalen Monitor). Kein Transport-Start, keine
   * Pattern. Beim Halter wirkungslos (sein Pfad bleibt unverändert).
   */
  /** TODO I1: zuletzt angewandter Folger-Klick-Angleich (null beim Halter/ohne Folgen). */
  public followClickAlignment: ClickAlignment | null = null;

  public followSharedClock(state: SharedClockState | null): void {
    if (this.monitor.isMainHolderActive()) { this.followedClock = null; this.followClickAlignment = null; return; }
    const prev = this.followedClock;
    this.followedClock = state;
    if (!state || !state.playing) {
      // STOP des Mixer-Halters (jeder schreibt einen neuen Anker) hält auch die Klänge an, die
      // dieses Gerät in den Hauptmix liefert. Die private Hörprobe läuft weiter.
      if (state && prev && (prev.playing || state.anchorServerMs !== prev.anchorServerMs)) this.stopOwnSources();
      this.followClickAlignment = null;
      if (prev?.playing) this.v2LiveSink.followTransport({ playing: false, bpm: prev.bpm, stepCount: prev.stepCount, followPosition: 0, followFrame: 0, transportEpoch: prev.epoch });
      return;
    }
    const send = () => {
      const frame = this.v2LiveSink.currentContextFrame();
      if (frame === null || !this.followedClock?.playing) return;
      // TODO I1: Klick um die Main-Ausspielverzögerung dieses Geräts verschieben.
      const now = performance.now();
      const align = mainClickAlign.current(now);
      this.followClickAlignment = align;
      this.v2LiveSink.followTransport(buildFollowMessage(this.followedClock, now, this.sharedClockBridge?.serverOffsetMs() ?? 0, frame, align.delayMs, projectClockMeter()));
    };
    if (this.v2LiveSink.isConnected) send();
    else void this.connectV2LiveOutput().then((ok) => { if (ok) send(); });
  }

  private stopOwnSources(): void {
    for (const track of this.backendMainSourceChannels) this.v2LiveSink.stopSample(track);
    this.allNotesOffItSynth();
  }

  /**
   * AUDIO-2026-11-06-002: Step-Impuls des Worklets übernehmen.
   * Speist Step-Lampen (`onStepUpdate`/`addStepListener`) und damit die
   * dropMONK-Clock. Vorher hatte die `step`-Meldung des Prozessors keinen
   * Empfänger – `currentStep` blieb während der Wiedergabe stehen.
   */
  private onV2Step(info: V2StepInfo): void {
    if (!this.isPlaying) return;
    const raw = Math.trunc(info.step);
    if (!Number.isFinite(raw)) return;
    this.stepLatencySec = info.latencySec ?? 0;
    // Nur gerade Steps: ungerade liegen mit Swing neben dem 16tel-Raster.
    if (typeof info.absStep === 'number' && info.absStep >= 0 && info.absStep % 2 === 0) {
      this.lastTransportStep = { position: info.absStep, timeSec: info.timeSec, secondsPerStep: info.secondsPerStep };
    }
    this.captureLog.recordSequence(info.timeSec, this.stepLatencySec, info.triggered ?? 0, this.stepNoteCode);
    const count = this.stepCount;
    this.currentStep = ((raw % count) + count) % count;
    this.emitStep(this.currentStep);
  }

  /** Letzter gemeldeter gerader Step (absolute 16tel-Position, hörbare Kontextzeit); null = gestoppt/unbekannt. */
  private lastTransportStep: { position: number; timeSec: number; secondsPerStep: number } | null = null;

  /**
   * TODO 2.6 I4: Transportposition jetzt – absolute 16tel ab Takt 1 samt Tempo-
   * Segmenten. Beim Halter aus dem letzten Step der Worklet-Uhr (bleibt auch bei
   * Tempowechseln exakt), bei Nicht-Haltern aus der gemeinsamen Phase. `null`,
   * solange kein Transport läuft.
   */
  public getTransportPosition(): { sixteenth: number; segments: TempoSegment[] } | null {
    const meter = projectClockMeter();
    const followed = this.followedClock;
    if (!this.isPlaying) {
      if (!followed?.playing || this.monitor.isMainHolderActive()) return null;
      const position = sharedClockPosition(followed, this.sharedClockServerNow(), meter);
      return { sixteenth: Math.max(0, position), segments: tempoSegments(meter?.tempoMap, followed.bpm, meter?.timeSignature) };
    }
    if (!this.ctx) return null;
    const segments = tempoSegments(meter?.tempoMap, Tone.Transport.bpm.value, meter?.timeSignature);
    const last = this.lastTransportStep;
    if (last && last.secondsPerStep > 0) {
      return { sixteenth: Math.max(0, last.position + (this.ctx.currentTime - last.timeSec) / last.secondsPerStep), segments };
    }
    if (this.captureTransportStartSec === null) return null;
    return { sixteenth: Math.max(0, secondsToSixteenth(this.ctx.currentTime - this.captureTransportStartSec, segments)), segments };
  }

  /** TODO J5: Main-Latenz (s) des letzten Muster-Steps. */
  private stepLatencySec = 0;
  /** TODO J5: Notencode eines Muster-Kanals (siehe `sequenceNoteCode`). */
  private readonly stepNoteCode = (index: number): number => {
    const track = `channel${index + 1}` as TrackType;
    return sequenceNoteCode(this.v2LiveSink.stepSource(track, this.isTrackLoaded(track)));
  };
  /** TODO J5: Takt 1 in der Zeit der Stems (vor der Main-Latenz) oder null. */
  public get stemTransportStartSeconds(): number | null {
    return this.captureTransportStartSec === null ? null : this.captureTransportStartSec - this.stepLatencySec;
  }

  /** Exakter Transport-Start (Worklet-Frame + Sekunden) oder null. */
  public getCaptureTransportStart(): { frame: number; sec: number } | null {
    if (this.captureTransportStartSec === null || this.captureTransportStartFrame === null) return null;
    return { frame: this.captureTransportStartFrame, sec: this.captureTransportStartSec };
  }

  /**
   * TODO J2/I4: Takt 1 in der hörbaren Zeit dieses Geräts (Kontext-Frame), auch
   * ohne eigenen Transport. Beim Mixer-Halter der gemeldete Startframe, nach
   * einem Tempowechsel im Lauf aus dem letzten Step zurückgerechnet; beim Folger
   * aus der gemeinsamen Phase samt Main-Ausspielverzögerung. `null` = Transport steht.
   */
  public audibleTransportStart(): { frame: number; bpm: number } | null {
    if (!this.ctx) return null;
    const rate = this.ctx.sampleRate;
    if (!this.isPlaying) {
      const now = this.ctx.currentTime;
      const pos = this.getTransportPosition();
      if (!pos) return null;
      const delaySec = mainClickAlign.current(performance.now()).delayMs / 1000;
      return { frame: Math.round((now - sixteenthToSeconds(pos.sixteenth, pos.segments) + delaySec) * rate), bpm: pos.segments[0].bpm };
    }
    const start = this.getCaptureTransportStart();
    const last = this.lastTransportStep;
    const bpm = Tone.Transport.bpm.value;
    if (!start || !last) return start && { frame: start.frame, bpm };
    const meter = projectClockMeter();
    const segments = tempoSegments(meter?.tempoMap, bpm, meter?.timeSignature);
    const frame = Math.round((last.timeSec - sixteenthToSeconds(last.position, segments)) * rate);
    // Ohne Tempowechsel bleibt es beim exakt gemeldeten Frame.
    return { frame: Math.abs(frame - start.frame) < rate / 1000 ? start.frame : frame, bpm };
  }

  /**
   * IDEA-2026-10-07-A-F1 (Mehrgeräte-Relay): AudioContext-Uhr für das
   * Zurückrechnen entfernter Eingaben (Serverzeit → ctx-Sekunden); null ohne
   * Kontext. Main-Thread, nur beim Empfang einer Relay-Nachricht.
   */
  public getCaptureContextTime(): number | null {
    return this.ctx ? this.ctx.currentTime : null;
  }

  /**
   * IDEA-2026-10-07-A-F1: drumsamplerMONK-Eingabe ins Capture-Log (Pad oder
   * Step). Allokationsfrei (Ring mit vorallokierten Slots), Main-Thread.
   */
  public recordDrumCapture(kitId: string, soundId: string, velocity: number, kind: 'drum-pad' | 'drum-step'): void {
    if (!this.ctx) return;
    const track = pluginAudioChannels('drum')[0] ?? 'channel2';
    this.captureLog.recordDrum(this.ctx.currentTime, kind, track, kitId, soundId, velocity);
  }

  // AUDIO-P1-002: instrumentMONK-Noten/Worklet-Steuerung in eigener Fassade.
  private readonly instrumentNotes = new InstrumentNoteBridge({
    getSink: () => this.v2LiveSink,
  });
  /** WF-3: Pre-Mastering-Abgriff für das lokale Monitoring (ohne Mastering-Latenz). */
  private monitorTap: GainNode | null = null;
  // P0-6: Cue-Bus des lokalen Users (parallel zu MAIN, pre-Master abgegriffen).
  private cueBus: GainNode | null = null;
  private cueOutGain: GainNode | null = null;
  private cueTrackGains: Partial<Record<TrackType, GainNode>> = {};

  /**
   * Echte per-Kanal-Mischung: Jeder Track (channel1..8) hat eine eigene
   * Gain- und Pan-Stufe. Damit steuern die Mischpult-Fader tatsächlich die
   * Audiokette (statt nur nachbildende UI-Werte).
   *
   * AUDIO-P1-002: Der Kanalzug-Zustand liegt jetzt in `ChannelStripState`; die
   * Tone-Erzeugung der Knoten wird hereingereicht (Muster wie `SpatialBus`).
   */
  private readonly channelStrip = new ChannelStripState({
    createNodes: () => ({
      input: new Tone.Gain(1),
      gain: new Tone.Volume(0),
      low: new Tone.Filter(220, 'lowshelf'),
      mid: new Tone.Filter(1000, 'peaking'),
      high: new Tone.Filter(4000, 'highshelf'),
      pan: new Tone.Panner(0),
    }),
    now: () => this.ctx?.currentTime ?? Tone.now(),
  });

  /** DJ-Style Kanal-Filter (Lowpass/Highpass für jedes Kanal-Strip). */

  /**
   * AUDIO-P1-002: Graph-State-Serialisierung liegt in `audio/graphStateIO`.
   * Hier stehen nur die beiden Adapter: Leseseite (Strip/Sequencer/Spatial) und
   * Schreibseite (dieselben Knoten, Ramp 0.03 s bleibt in der Serialisierung).
   */
  private readonly graphStateSource: GraphStateSource = {
    bpm: () => Tone.Transport.bpm.value,
    swing: () => this.swing,
    gate: () => this.gate,
    scaleName: () => String(this.currentScaleName),
    allPatterns: () => this.sequencer.allPatterns(),
    synthNotes: () => [...this.sequencer.getSynthNotes()],
    masterVolumeDb: () => this.masterVolume?.volume.value,
    spatialSetupId: () => this.spatial.getSetupId(),
    channelGainDb: (track) => this.channelStrip.gainNode(track)?.volume.value,
    channelPan: (track) => this.channelStrip.panNode(track)?.pan.value,
  };

  private readonly graphStateSink: GraphStateSink = {
    setBpm: (bpm) => { Tone.Transport.bpm.value = bpm; },
    setSwing: (value) => { this.swing = value; },
    setGate: (value) => { this.gate = value; },
    setScaleName: (name) => { this.currentScaleName = name; },
    loadPatterns: (patterns, synthNotes, bpm) => this.loadPatterns(patterns, synthNotes, bpm),
    hasTrack: (track) => track in this.sequencer.allPatterns(),
    ensureChannelNode: (track) => { this.ensureChannelNode(track); },
    rampChannelGainToDb: (track, db, ramp) => this.channelStrip.rampGainToDb(track, db, ramp),
    setChannelPan: (track, pan) => this.channelStrip.setPan(track, pan),
    rampMasterVolumeTo: (db, ramp) => { this.masterVolume.volume.rampTo(db, ramp); },
    setSpatialSetup: (id) => { this.setSpatialSetup(id); },
    warn: (message, cause) => console.warn(message, cause),
  };

  private samplePlayers: Record<string, Tone.Player> = {};
  // AUDIO-P1-002: Preview/Track-Load in eigener Fassade (Tone-Erzeugung injiziert).
  private readonly samplePreview = new SamplePreview({
    ensureInitialized: () => this.ensureInitialized(),
    ensureChannelNode: (track) => this.ensureChannelNode(track),
    getChannelInput: (track) => (this.channelStrip.inputNode(track) as unknown as AudioNode | undefined) ?? null,
    canLoadTrack: (track) => this.canLoadTrack(track),
    getSamplePlayer: (track) => this.samplePlayers[track] ?? null,
    setSamplePlayer: (track, player) => { this.samplePlayers[track] = player as unknown as Tone.Player; },
    deleteSamplePlayer: (track) => { delete this.samplePlayers[track]; },
    getTrackSampleUrl: (track) => this.trackSampleUrl[track] ?? null,
    setTrackSampleUrl: (track, url) => { this.trackSampleUrl[track] = url; },
    bridgeBufferToV2: (track, buffer) => { this.bridgeAudioBufferToV2(track, buffer); },
    triggerV2Sample: (track) => { this.v2LiveSink.triggerSample(track, { loop: false, rate: 1, offset: 0 }); },
    getMusicBuffer: (url) => this.getMusicBuffer(url),
    // AUDIO-P3-001 (2026-09-23): `createPlayerFromUrl` ist entfernt. Es erzeugte
    // einen `Tone.Player(url).toDestination()` mit autostart - der letzte zweite
    // Pfad zur ctx.destination und die Ursache dafür, dass eine Hörprobe doppelt
    // klang (einmal direkt, einmal über den V2-Sink). Die Hörprobe läuft jetzt
    // ausschließlich über den V2-Sink, wie es init() zusichert.
    createPlayerFromBuffer: (buffer, connectTo) => {
      const player = new Tone.Player(buffer as Tone.ToneAudioBuffer);
      if (connectTo) player.connect(connectTo as never);
      return player as unknown as AudioPlayerLike;
    },
    decodeToV2: (url, onBuffer) => {
      const _buf = new Tone.ToneAudioBuffer(url, (buf) => {
        const audioBuffer = buf.get();
        if (audioBuffer) onBuffer(audioBuffer as unknown as AudioBuffer);
      }, () => {
        // AUDIO-P3-001 (2026-09-23): Die Hörprobe läuft ausschließlich über
        // diesen Weg. Ein Dekodier-Fehler darf deshalb nicht mehr still bleiben -
        // vorher war er unsichtbar, weil der entfernte Direkt-Player noch klang.
        console.warn('[audioEngine] Hörprobe nicht dekodierbar - keine Wiedergabe:', url);
      });
      void _buf;
    },
  });
  // AUDIO-P1-002: Decode-Cache in eigener Fassade (Tone-Erzeugung injiziert).
  private readonly musicBuffers = new MusicBufferCache<Tone.ToneAudioBuffer>({
    create: (url, onload, onerror) => {
      void (async () => {
        const data = await fetchTitleData(url);
        await this.ensureInitialized();
        if (!this.ctx) throw new Error('kein AudioContext');
        onload(new Tone.ToneAudioBuffer().set(await decodeTitle(data, this.ctx)));
      })().catch(onerror);
    },
  });
  private trackSampleUrl: Record<TrackType, string | null> = {
    channel1: null, channel2: null, channel3: null, channel4: null,
    channel5: null, channel6: null, channel7: null, channel8: null
  };

  public currentScaleName: keyof typeof MUSIC_SCALES = 'A Minor Pentatonic';
  public currentStep = 0;
  /** Schrittanzahl des Sequencers (16 oder 32 Steps). */
  public stepCount: 16 | 32 = 16;
  public onStepUpdate: (step: number) => void = () => {};
  public onBeatCallback: (step: number) => void = () => {};

  /**
   * AUDIO-P1-002: Sequencer-/Pattern-Zustand (Patterns, synthNotes, Mute-Flags,
   * Step-Listener) liegt in `SequencerState`; Step-/Transportform bleibt hier.
   * Der V2-Sink und der öffentliche `onStepUpdate`-Callback werden hereingereicht.
   */
  private readonly sequencer = new SequencerState(
    {
      setLivePattern: (track, pattern) => { this.v2LiveSink.setPattern(track, pattern); },
      getStepCount: () => this.stepCount,
      getCurrentStep: () => this.currentStep,
    },
    (step) => this.onStepUpdate(step),
  );

  /** Wahr, während ein gespiegelter Stand übernommen wird (kein Re-Send). */
  private applyingSessionPatterns = false;

  /**
   * IDEA-2026-10-07-A-F2: Engine-Kanal-Pattern als Session-State. Jede
   * Pattern-Änderung (setStep/setPattern/Laden) wird in den Spiegel-Store
   * geschrieben und über den Capture-Relay-Socket gesendet; der Server
   * speichert den Stand und spiegelt ihn an die anderen Geräte (eigenes Echo
   * kommt zurück und setzt die Server-Version als neue Basis). Nur der
   * drumsampler-Halter darf senden (Server prüft) - wer den Lock nicht hält,
   * verwirft der Server still.
   */
  private publishSessionPatterns(): void {
    if (this.applyingSessionPatterns) return;
    publishLocalPatterns(this.getSequencerPatterns());
  }

  /**
   * IDEA-2026-10-07-A-F2: gespiegelten Stand (vom Server gesendet - Echo der
   * eigenen Sendung, Stand eines anderen Sequencer-Halters oder Antwort auf
   * pattern-request) in die LOKALE Engine übernehmen - dadurch spielt Main
   * die Kanal-Steps auch dann, wenn der drumsampler-Halter nicht mixerMONK
   * hält (sein Gerät war bisher die einzige Stelle, die sie hatte). Während
   * der Übernahme wird das eigene Senden unterdrückt.
   */
  public applySessionPatterns(patterns: SessionPatterns): void {
    this.applyingSessionPatterns = true;
    try {
      for (const track of Object.keys(patterns) as TrackType[]) {
        const steps = patterns[track];
        if (Array.isArray(steps) && (steps.length === 16 || steps.length === 32)) {
          this.sequencer.setPattern(track, steps);
        }
      }
    } finally {
      this.applyingSessionPatterns = false;
    }
  }

  /** Registriert einen Step-Listener; liefert eine Deregistrierungs-Funktion. */
  public addStepListener(cb: (step: number) => void): () => void {
    return this.sequencer.addStepListener(cb);
  }

  /** Verteilt einen Step an den Legacy-Callback und alle registrierten Listener. */
  private emitStep(step: number): void {
    this.sequencer.emitStep(step);
  }

  // Lookahead Scheduler (P2-1: 8–15 ms adaptiv; Worklet-Clock ist Primärquelle)
  private isPlaying = false;
  private lookahead = 15.0; // ms (Standard im Latenz-Budget)
  // AM-E6-2: Adaptive Latenz-Policy (Xrun-Eskalation + stabile Fenster).
  private latencyPolicy = new AdaptiveLatencyController('playback');
  // AM-E6-5: Audio-Idle-Detection (Context suspend/resume zur Energie-Optimierung).
  private idleDetector = new AudioIdleDetector({
    timeoutMs: 5 * 60 * 1000,
    onIdle: () => this.suspendForIdle(),
    onActive: () => this.resumeFromIdle(),
  });

  // --- Task 2: Swing & Gate Parameter (einheitliches Sequencermodell) ---
  public swing = 0.0; // 0..1 – Shuffle-Anteil auf ungeraden 16teln
  public gate = 0.9;  // 0..1 – Gate-Länge relativ zur Step-Dauer

  /** P2-1: aktuelles Lookahead-Budget (8–15 ms adaptiv). */
  public getLookaheadMs(): number {
    return this.lookahead;
  }

  /** P2-1/AM-E6-2: Xrun/Underrun melden → Lookahead adaptiv erhöhen (max 15 ms). */
  public reportXrun(): void {
    this.lookahead = this.latencyPolicy.recordXrun();
    telemetry.recordXrun('audio-engine');
  }

  /** AM-E6-2: Stabiles Audio-Fenster → Xrun-Zähler langsam abbauen (Latenz vs. Durchsatz). */
  public reportStableWindow(): void {
    this.lookahead = this.latencyPolicy.recordStableWindow();
  }

  /** AM-E6-5: Audio-Context bei Idle suspendieren (Energie sparen). */
  public getAudioIdleState(): boolean {
    return this.idleDetector.isIdle();
  }

  private suspendForIdle(): void {
    try {
      const ctx = this.ctx as unknown as { suspend?: () => Promise<void>; state?: string } | null;
      if (ctx && typeof ctx.suspend === 'function' && ctx.state === 'running') {
        void ctx.suspend().catch(() => { /* bereits geschlossen */ });
      }
    } catch { /* Context nicht verfügbar */ }
  }

  private resumeFromIdle(): void {
    try {
      const ctx = this.ctx as unknown as { resume?: () => Promise<void>; state?: string } | null;
      if (ctx && typeof ctx.resume === 'function' && ctx.state === 'suspended') {
        void ctx.resume().catch(() => { /* bereits geschlossen */ });
      }
    } catch { /* Context nicht verfügbar */ }
  }

  /**
   * P1-3/P2-1 + RT-AUDIT-P1-012: Audio-Settings anwenden.
   * - Latency-Profil steuert das Scheduler-Lookahead adaptiv (8–15 ms) – sofort.
   * - `latencyHint` und Sample-Rate wirken nur im AudioContext-Konstruktor:
   *   `Tone.setContextOptions` übergibt sie dem Live-Context, solange er
   *   noch nicht existiert. Läuft er bereits mit anderen Werten, meldet
   *   `getAudioContextConfig().restartRequired` das ehrlich (kein Shim-Wert,
   *   der eine Wirkung nur vortäuscht).
   */
  public applyLatencyProfile(hint: LatencyProfile, sampleRate?: number): void {
    this.latencyPolicy.applyProfile(hint);
    this.lookahead = this.latencyPolicy.snapshot().lookaheadMs;
    try {
      const toneCtx = Tone.getContext() as unknown as { lookAhead?: number };
      if (toneCtx && Number.isFinite(toneCtx.lookAhead as number)) {
        toneCtx.lookAhead = this.lookahead / 1000;
      }
    } catch { /* Tone-Context noch nicht verfügbar */ }
    if (Number.isFinite(sampleRate as number) && (sampleRate as number) > 0) {
      this.preferredSampleRate = sampleRate as number;
    }
    Tone.setContextOptions({ latencyHint: hint, sampleRate: this.preferredSampleRate ?? undefined });
  }

  /**
   * P1-3: Vom Nutzer gewünschte Sample-Rate (wird beim Context-Aufbau genutzt).
   * null = Gerätestandard – keine erzwungene Rate, damit der Browser nicht
   * ungefragt zwischen Context- und Hardware-Rate resamplen muss.
   */
  public preferredSampleRate: number | null = null;

  /**
   * RT-AUDIT-P1-012: Gewünschte vs. tatsächlich aktive Context-Einstellungen.
   * `restartRequired`: der laufende Context weicht ab – die Werte greifen erst
   * mit einem neuen AudioContext.
   */
  public getAudioContextConfig(): {
    desired: { sampleRate: number | null; latencyHint: string | number | null };
    active: { sampleRate: number; latencyHint: string | number | null; optionsRejected: boolean } | null;
    restartRequired: boolean;
  } {
    const wanted = Tone.getContextOptions();
    const desired = { sampleRate: wanted.sampleRate ?? null, latencyHint: wanted.latencyHint ?? null };
    const info = Tone.activeAudioContextInfo();
    const active = info ? { sampleRate: info.sampleRate, latencyHint: info.latencyHint ?? null, optionsRejected: info.optionsRejected } : null;
    const restartRequired = active !== null
      && ((desired.sampleRate !== null && active.sampleRate !== desired.sampleRate)
        || active.latencyHint !== desired.latencyHint);
    return { desired, active, restartRequired };
  }

  /** NEW-MONK-8/P2-2: Swing systemweit setzen (Worklet-Clock + Scheduler). */
  public setSwing(swing: number): void {
    this.swing = Math.max(0, Math.min(1, swing));
    this.v2LiveSink.updateTransport({ swing: this.swing });
  }

  // --- instrumentMONK: sample-genauer Instrumenten-Synthesizer (AudioWorklet) ---
  /** Gain-Knoten des it-synth-Worklets (lazy erzeugt, P0-2). */
  private itSynthGain: Tone.Gain | null = null;
  /** Lädt den Synth-Graph nur bei erster Aktivierung (kein globaler Noise bei OFF). */
  private synthGraphPromise: Promise<void> | null = null;
  /** P0-2: Aktive Plugin-IDs (Audio-Einspeisung). */
  private activePluginIds = new Set<string>();

  // Dropout-/Underrun-Zähler aus dem Audio-Thread (analyzerProcessor).
  public dropoutCount = 0;
  public onDropout: ((count: number) => void) | null = null;

  // --- Task 4: Monitor/Cue-Busse (1..4 Personen, je Mitarbeiter ein eigener Mix) ---
  public monitorCount = 4;
  private privateMainGeneration = 0;
  private privateMainSource: MediaStreamAudioSourceNode | null = null;
  private privateMainGain: GainNode | null = null;
  private privateMainPlayback: HTMLAudioElement | null = null;
  // AUDIO-P1-002: Cue-/Monitor-Zustand in eigener Fassade (src/audio/monitorRoutingFacade.ts).
  private readonly monitor = new MonitorRoutingState({
    getSink: () => this.v2LiveSink,
    ensureInitialized: () => this.ensureInitialized(),
    getCount: () => this.monitorCount,
    onPlan: (plan) => { if (this.privateMainGain) this.privateMainGain.gain.value = plan.mainMonitorGain; },
  });


  // AUDIO-P1-002: Worklet-Steuerung in eigener Fassade (src/audio/workletParamBridge.ts);
  // die Engine reicht nur Node-Zugriffe, Zeitquelle und V2-Spiegelung hinein.
  private readonly worklets = new WorkletParamBridge({
    getEffectNode: () => this.effectNode,
    setEffectNode: (node) => { this.effectNode = node; },
    getDynamicsNode: () => this.dynamicsNode,
    getDspNode: () => (this.dspNode as AudioWorkletNode | undefined) ?? null,
    getMasteringNode: () => (this.masteringNode as AudioWorkletNode | undefined) ?? null,
    getEqNode: () => (this.eqNode as AudioWorkletNode | undefined) ?? null,
    getGranularNode: () => this.granularNode,
    getFm6Node: () => this.fm6Node,
    getDrumSynthNode: () => this.drumSynthNode,
    getRawContext: () => {
      const raw = (this.ctx && typeof (this.ctx as unknown as { createGain?: unknown }).createGain === 'function')
        ? this.ctx
        : (Tone.context as unknown as { rawContext?: unknown })?.rawContext;
      return raw && typeof (raw as { createGain?: unknown }).createGain === 'function' ? (raw as BaseAudioContext) : null;
    },
    now: () => Tone.now(),
    // TODO 3.5 Lücke 2: der Dynamics-Insert hat kein Backend-Main-Gegenstück und ändert Main
    // nicht hörbar (Backend = Wahrheit) – im Monitor daher nicht mehr gespiegelt (bleibt aus).
    mirrorDynamics: () => undefined,
    // TODO 2.1: der Send-Bus folgt NICHT dem lokalen Worklet-Spiegel, sondern dem Session-Stand
    // (effectMONK-Modus/Halter/Delegation + backendMain-Settings) wie der Backend-Main:
    // `setMonitorSendEffect` aus `useMonitorSendEffect`.
    mirrorFx: () => undefined,
    // TODO 3.5 Lücke 1: dspMONK wirkt im Backend-Main je Quelle (`dsp.parameters.targets`,
    // AGENTS.md #15 „Stimmen“), nicht auf der Summe. Der Monitor legt es daher NICHT mehr auf
    // seine Summe; die Summen-DSP-Stufe trägt nur noch Makro 1 (`setMasterFilter`).
    mirrorDsp: () => undefined,
    mirrorMastering: (threshold, ratio, makeup, ceiling) => this.v2LiveSink.setMasterMastering(threshold, ratio, makeup, ceiling),
  });

  constructor() {
    // G6: Hintergrundanalyse pausiert, solange der Transport läuft.
    registerAnalysisBusyProbe(() => this.isPlaying);
    // Nur der echte Main-Bus wird als Audio-Node vorgehalten. USER_1..4/MON1..4
    // waren tote Tone.Volume-Knoten ohne Ausgang – die Cue-Matrix lebt als
    // Zustand in `MonitorRoutingState` und wird von `planMonitorRouting` verdrahtet.
    this.masterBuses['GLOBAL_MASTER'] = new Tone.Volume(0);
  }
  public async init() { // NOSONAR: bewusst komplexe Audio-/DSP-/UI-Logik; Refactoring wuerde Risiko erhoehen
    if (this.initialized) return;

    // AUDIO-P1-012: Gespeicherte AudioContext-Optionen (sampleRate, latencyHint)
    // anwenden, bevor der Context erzeugt oder reaktiviert wird.
    applyAudioContextSettings();
    setAudioSession('playback');

    // Stellt sicher, dass ein AudioContext existiert (Browser-Autoplay-Gate):
    // Ohne Tone.start() ist Tone.context ggf. nicht lauffähig, wodurch
    // `new AudioWorkletNode(this.ctx, …)` mit "Argument 1 does not implement
    // BaseAudioContext" scheitert.
    try {
      await Tone.start();
      await Tone.context.resume();
    } catch (ctxErr) {
      console.warn('Tone/Context konnte nicht sicher gestartet werden:', ctxErr);
    }
    // Gültigen AudioContext sicherstellen. `instanceof AudioContext` (bzw.
    // `window.AudioContext`) fängt auch den Fall ab, dass rawContext nur im
    // eigenen Kontext-Dummy-Fenster existiert, aber `new AudioWorkletNode`
    // trotzdem 'Argument 1 does not implement BaseAudioContext' wirft.
    const Win = typeof window !== 'undefined' ? window : globalThis;
    const AudioContextCtor = (Win as any).AudioContext || (Win as any).webkitAudioContext;
    const rawCtx = Tone.context?.rawContext;
    // Tone 15 (standardized-audio-context) liefert in `rawContext` einen
    // Wrapper, KEINEN nativen AudioContext. `new AudioWorkletNode(wrapper)`
    // scheitert dann mit "parameter 1 is not of type 'BaseAudioContext'".
    // Der echte native Context liegt in `_nativeContext` (Fallback:
    // `_nativeAudioContext`). Erst danach duck-typen, damit ältere Tone-
    // Versionen (rawContext ist bereits nativ) weiter funktionieren.
    const unwrappedCtx =
      (rawCtx as any)?._nativeContext ??
      (rawCtx as any)?._nativeAudioContext ??
      rawCtx;
    // Firefox-Robustheit: `instanceof AudioContext` schlägt in Firefox fehl,
    // weil Tone den Context in einem anderen Realm/Global erzeugt (constructor
    // name leer). Wir validieren per Duck-Typing: createGain + audioWorklet +
    // destination reichen aus, um Worklets zu registrieren.
    const looksLikeAudioContext = (c: unknown): c is AudioContext =>
      c != null &&
      typeof (c as any).createGain === 'function' &&
      typeof (c as any).audioWorklet?.addModule === 'function' &&
      typeof (c as any).destination === 'object';
    const validCtx = looksLikeAudioContext(unwrappedCtx) ? (unwrappedCtx as AudioContext) : null;

    if (!validCtx) {
      console.error('Kein gültiger AudioContext verfügbar – AudioEngine läuft abgesichert ohne Worklets.');
      try {
        const Ctor = AudioContextCtor || (globalThis as any).AudioContext || (globalThis as any).webkitAudioContext;
        this.ctx = Ctor ? new Ctor() : (null as unknown as AudioContext);
        if (!this.ctx) throw new Error('kein AudioContext-Konstruktor verfügbar');
      } catch (e2) {
        // Letzter Ausweg: gar kein echter AudioContext (Stumm/Silent-Betrieb).
        this.ctx = null as unknown as AudioContext;
        console.error('AudioContext konnte nicht erstellt werden – AudioEngine stumm.', e2);
      }
    } else {
      this.ctx = validCtx;
    }

    // Context-Suspend/Resume beobachten (Autoplay-Gate, OS-Sleep, Device-Wechsel).
    // Phase 9: Der V2-Transport läuft im AudioWorklet; der Main-Thread steuert
    // nur noch den Zustand und meldet den Context-State an die UI.
    // Die ENTSCHEIDUNG (welcher Wechsel was bedeutet) liegt als reine Funktion
    // in `src/core/audio/live/contextRecovery.ts` und ist dort getestet; hier
    // steht nur der Effekt.
    try {
      keepAwake(this.ctx);
      this.ctx.onstatechange = () => {
        const state = this.ctx?.state;
        const action = decideContextRecovery(state, this.isPlaying, this.wasPlayingBeforeSuspend);
        if (action === 'interrupt') {
          this.wasPlayingBeforeSuspend = true;
          this.isPlaying = false;
          this.v2LiveSink.stopTransport();
        } else if (action === 'resume') {
          this.wasPlayingBeforeSuspend = false;
          this.isPlaying = true;
          // Transport-Epoche erneuern: die alten Raster-Anker gelten fuer die
          // unterbrochene Zeitachse nicht mehr. Der Neustart verwirft im
          // Worklet zugleich die vorgemerkten Steps (`stepQueue.clear` im
          // `transport`-Handler) und meldet `transport-started` neu.
          this.captureTransportStartSec = null;
          this.captureTransportStartFrame = null;
          this.lastTransportStep = null;
          this.startV2Transport();
        }
        this.onStateChange?.(state ?? 'closed');
      };
    } catch { /* kein onstatechange verfügbar */ }

    // WICHTIG (Befund 2026-09-18): erst die Worklet-MODULE registrieren, dann
    // Knoten bauen. Vorher lief das Laden nur in der React-Startkette; die
    // Knoten entstanden parallel dazu, und fuenf von zehn (dynamics, granular,
    // fm6, drumsynth, lufs) fielen dauerhaft auf einen Gain-Pass-through zurueck.
    // `ensureAudioWorkletsLoaded` ist single-flight - mehrfacher Aufruf kostet
    // nichts.
    try {
      const res = await ensureAudioWorkletsLoaded({ ctx: this.ctx as unknown as { audioWorklet?: { addModule: (u: string) => Promise<unknown> } } });
      if (res.fallback.length > 0) {
        console.warn(`[worklets] ${res.fallback.length} Prozessor(en) ohne Modul (Dummy aktiv):`, res.fallback.join(', '));
      }
    } catch (workletErr) {
      console.warn('[worklets] Laden der Module fehlgeschlagen:', (workletErr as Error).message);
    }

    // Worklets robust erzeugen: Fehlt eine module-Registrierung (oder der
    // Context ist nicht nutzbar), liefert der Helfer einen neutralen Gain-Knoten
    // als Platzhalter (kein harter Reject von init()).
    // RT-AUDIT-P2-020: Die acht Legacy-Worklet-Knoten (dsp/eq/mastering/effect/
    // dynamics/granular/fm6/drumsynth) wurden hier erzeugt, aber NIE an den
    // Ausgang gehaengt – sie taeuschten eine aktive Kette vor. Die App hoert
    // ausschliesslich ueber den V2-Sink (AudioWorklet). Die Knoten entfallen
    // ersatzlos; die Getter der workletParamBridge liefern jetzt null
    // (Aufrufer nutzen `?.`).
    this.sharedWaveformBuffer = new Float32Array(128);
    // Main-Thread-Underrun-Messung (getOutputTimestamp) → Telemetrie + UI.
    this.v2LiveSink.startUnderrunWatch((total) => {
      this.dropoutCount = total;
      this.onDropout?.(total);
      telemetry.recordXrun('v2-sink-underrun');
    });
    // TODO K1: Render-Last host-seitig (renderCapacity bzw. getOutputTimestamp) für perforMONK.
    // Kontext kann während der asynchronen Initialisierung schon geschlossen sein.
    this.stopRenderLoadProbe?.();
    this.stopRenderLoadProbe = this.ctx ? startRenderLoadProbe(this.ctx as unknown as RenderLoadContext) : null;

    // Phase 9: KEINE Legacy-Mastering-/Synth-Kette und KEIN zweiter Pfad zur
    // ctx.destination mehr. Der hörbare Ausgang läuft ausschließlich über
    // v2LiveSink (AudioWorklet). Die unten gepflegten Zustände (channelGains,
    // masterVolume, mutedStems, monitorPlan) werden per syncV2FromV1 in den
    // V2-Graph gespiegelt.
    //
    // AUDIO-P3-001 (2026-09-23) - Präzisierung nach Prüfung, damit die Zusage
    // nicht mehr ist als sie hält:
    //  - ENTFERNT: `createPlayerFromUrl` (Tone.Player(url).toDestination() mit
    //    autostart) und die zwei Preview-Fallbacks `?? ctx.destination` /
    //    `else synth.toDestination()`. Die Hörprobe klang dadurch doppelt und
    //    lief an Fader/EQ/Pan und der Monitor-/Cue-Policy vorbei.
    //  - GEPARKT, nicht entfernt (öffentliche API, wird von Tests berührt):
    //    `connectLiveWorkletChain()` verdrahtet itSynth -> eq -> mastering ->
    //    ctx.destination; die App ruft es nicht auf (nur
    //    tests/audioEngine.test.ts:164). Wer es aufruft, baut genau den zweiten
    //    Pfad wieder auf, den dieser Block ausschließt.
    //  - GEPARKT: `applyMasterOutputRouting()` + Feld `outputGain` sind
    //    wirkungslos, weil `outputGain` nirgends ein GainNode zugewiesen bekommt
    //    (nur `= null` in dispose()). Die echte 2.0/2.1-Umschaltung macht
    //    `v2LiveSink.setOutputLayout()`. Kein zweiter Pfad - aber toter Code.
    this.masterVolume = new Tone.Volume(-6);

    // UI-2026-11-06-003: gespeicherten lokalen Kopfhörerpegel VOR dem ersten
    // Sink-Verbinden übernehmen. `syncV2FromV1`/`applyPlan` schickt den Wert
    // beim Aufbau des V2-Monitor-Graphs mit – der Regler steht damit ab dem
    // ersten Ton auf dem gespeicherten Stand, nicht erst nach dem Öffnen der
    // Einstellungen.
    this.monitor.setLocalMonitorGain(readStoredLocalMonitorGain());

    // Kanal-Grundpegel für das Demo-Pattern (Zustand, wird in den V2-Graph gespiegelt).
    this.ensureChannelNode('channel1');
    this.ensureChannelNode('channel2');
    this.ensureChannelNode('channel3');
    this.ensureChannelNode('channel7');
    this.channelStrip.setGainDb('channel1', 0.8);
    this.channelStrip.setGainDb('channel2', 0.6);
    this.channelStrip.setGainDb('channel3', 0.7);
    this.channelStrip.setGainDb('channel7', 0.8);

    // Apply routing.json only now that all audio nodes exist.
    await this.applyRoutingConfig();

    this.initialized = true;

    // P2-2: MONASTRYmasterclock als singulären Timing-Regler an die Engine
    // binden (Worklet-Clock bleibt die einzige Timing-Quelle im Audio-Pfad).
    try {
      masterClock.attach(this);
    } catch (e) {
      console.warn('masterClock konnte nicht angebunden werden:', e);
    }

    // Sicherstellen, dass beim ersten Start ein hörbarer Drum-Loop aktiv ist.
    this.ensureDemoPattern();

    // P0-1/P0-4: Start-Silence – beim Studio-Eintritt ist kein Plugin aktiv,
    // deshalb startet der Master stumm. `activatePlugin()` hebt das Gate auf.
    try {
      this.setIdleSilence(this.activePluginIds.size === 0);
    } catch (e) {
      console.warn('Start-Silence konnte nicht gesetzt werden:', (e as Error).message);
    }
  }

  /** P2-2: Diagnose-Snapshot der singulären Master-Clock (für perfMONK/Audit). */
  public getClockDiagnostics() {
    return masterClock.getDiagnostics();
  }

  /**
   * Stellt sicher, dass ein hörbares Standard-Drum-Pattern vorliegt.
   * Sampler-Kanäle (channel4/5/6/8) spielen nur, wenn ein Sample zugewiesen
   * ist; die synthetischen Stimmen (kick/hat/clap/bass) laufen immer.
   */
  public ensureDemoPattern(): void {
    // Nur befüllen, wenn noch nichts programmiert wurde (Logik in SequencerState).
    const filled = this.sequencer.ensureDemoPattern();
    if (!filled) return;
    this.publishSessionPatterns();
    this.emitStep(this.currentStep);
  }

  /** Schaltet den Sequencer zwischen 16 und 32 Steps um (Patterns werden gepolstert). */
  public setStepCount(count: 16 | 32): void {
    if (count !== 16 && count !== 32) return;
    this.stepCount = count;
    this.sequencer.normalizeAll(count);
    this.currentStep = this.currentStep % count;
    this.v2LiveSink.updateTransport({ stepCount: count });
    this.syncV2PatternsToLiveSink();
    this.publishSessionPatterns();
    this.emitStep(this.currentStep);
  }

  /** Globales Transport-Tempo setzen (clamped, z. B. für Sprach-/KI-Steuerung). */
  public setBpm(bpm: number): void {
    if (!Number.isFinite(bpm)) return;
    const value = Math.max(30, Math.min(300, bpm));
    Tone.Transport.bpm.value = value;
    // Phase 9: BPM sample-genau über den V2-Transport (V2SampleClock).
    this.v2LiveSink.updateTransport({ bpm: value });
    if (this.isPlaying) this.publishSharedClock(true, false);
  }

  /** Aktuelles Transport-Tempo (BPM). */
  public getBpm(): number {
    return Tone.Transport.bpm.value;
  }

  /**
   * TODO 2.6 I4-Rest: Tempo/Taktart an der aktuellen Transportposition (Tempo-
   * Map der Session, Takt 1 = exakter Transport-Start aus dem Worklet).
   * `segmentSeconds` = Sekunden seit Beginn des gültigen Segments (immer eine
   * Takt-Eins); gestoppt Projekt-BPM/-Taktart und 0. `Tone.Transport.bpm`
   * bleibt das Projekt-Tempo (Segment 0, Basis des Worklets und der Phase).
   */
  public getTransportTempoNow(): { bpm: number; timeSig: unknown; segmentSeconds: number; mapped: boolean } {
    const pos = this.getTransportPosition();
    if (!pos) return { bpm: Tone.Transport.bpm.value, timeSig: projectClockMeter()?.timeSignature, segmentSeconds: 0, mapped: false };
    const t = tempoAtSeconds(sixteenthToSeconds(pos.sixteenth, pos.segments), pos.segments);
    return { bpm: t.bpm, timeSig: t.timeSig, segmentSeconds: t.segmentSeconds, mapped: pos.segments.length > 1 };
  }

  /**
   * TODO 2.6 I4-Rest: Dauer von `bars` Takten ab der Kontextzeit `ctxSec`
   * über die Tempo-Map; null ohne Map/Anker (Aufrufer nutzt dann Projektwerte).
   */
  public barsDurationAtContextTime(ctxSec: number, bars: number): number | null {
    const meter = projectClockMeter();
    const start = this.captureTransportStartSec;
    if (!meter?.tempoMap || meter.tempoMap.length === 0 || start === null || !Number.isFinite(ctxSec)) return null;
    const segs = tempoSegments(meter.tempoMap, Tone.Transport.bpm.value, meter.timeSignature);
    if (segs.length < 2) return null;
    return barsDurationFrom(ctxSec - start, bars, segs);
  }

  /** Läuft der Transport gerade? */
  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  /** Kanal-Fader als lineares Gain (0..1.5) zurücklesen. */
  public getChannelGain(track: TrackType): number {
    return this.channelStrip.getGain(track);
  }

  /** Kanal-Pan (-1..1) zurücklesen. */
  public getChannelPan(track: TrackType): number {
    return this.channelStrip.getPan(track);
  }

  /** Setzt einen einzelnen Drum-Step. */
  public setStep(track: TrackType, step: number, on: boolean): void {
    this.sequencer.setStep(track, step, on);
    this.publishSessionPatterns();
  }

  /** Setzt das Muster eines Kanals (16 oder 32 Steps). */
  public setPattern(track: TrackType, steps: boolean[]): void {
    this.sequencer.setPattern(track, steps);
    this.publishSessionPatterns();
  }

  /**
   * Übernimmt komplett Patterns + synthNotes aus der Sequenzer-/Preset-Logik,
   * damit die AudioEngine exakt das spielt, was die UI anzeigt.
   */
  public loadPatterns(
    patterns: Record<string, boolean[]>,
    synthNotes?: number[],
    bpm?: number
  ): void {
    this.sequencer.applyLoadedPatterns(patterns, synthNotes);
    if (bpm && Number.isFinite(bpm) && bpm > 20 && bpm < 300) {
      Tone.Transport.bpm.value = bpm;
    }
    this.syncV2PatternsToLiveSink();
    this.publishSessionPatterns();
    this.v2LiveSink.updateTransport({ bpm: Tone.Transport.bpm.value, stepCount: this.stepCount });
  }

  /** Applies public/routing.json to the audio graph after nodes are created. */
  private async applyRoutingConfig() {
    try {
      // Timeout-Schutz: Wenn routing.json nicht schnell kommt (z.B. Server down
      // im Dev), darf init()/play() NIEMALS hängenbleiben.
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 8000);
      const response = await fetch('/routing.json', { signal: controller.signal });
      clearTimeout(t);
      if (!response.ok) {
        console.warn('routing.json not found, skipping routing config.');
        return;
      }
      const rawRoutingConfig = await response.json();
      const routingConfig = validatePreset(rawRoutingConfig);
      if (!validateRouting(routingConfig as any)) {
        throw new Error('Invalid routing configuration');
      }

      if (routingConfig.global) {
        if (routingConfig.global.tempo) Tone.Transport.bpm.value = routingConfig.global.tempo;
        if (routingConfig.global.masterVolume !== undefined) this.masterVolume.volume.value = routingConfig.global.masterVolume;
      }
      // F7: Track-Params UND Pattern aus routing.json anwenden.
      // Phase 9: Synth-Stimmen werden über die V2-Rollen abgebildet; die
      // Parameter fließen als Synth-Sources in den V2-Sink.
      if (routingConfig.tracks && Array.isArray(routingConfig.tracks)) {
        routingConfig.tracks.forEach(trackConfig => {
          const ch = routingTrackToChannel(trackConfig.id);
          if (ch && Array.isArray(trackConfig.patterns)) {
            this.sequencer.applyRawPattern(ch, trackConfig.patterns as boolean[]);
          }
        });
      }
      // F7: Bus-Effekte auf die V2-Master-Kette anwenden.
      if (routingConfig.buses && Array.isArray(routingConfig.buses)) {
        for (const bus of routingConfig.buses) {
          if (!bus.effects || !Array.isArray(bus.effects)) continue;
          for (const fx of bus.effects) this.applyRoutingBusEffect(fx.type, fx.params);
        }
      }
      // Connections sind im Live-Graph fest verdrahtet (Kanalzug → GLOBAL_MASTER).
      // Wir validieren sie hier gegen die bekannten Bus-/Track-IDs und loggen
      // Abweichungen, statt eine zweite, divergente Graph-Quelle aufzubauen.
      if (routingConfig.connections && Array.isArray(routingConfig.connections)) {
        const trackIds = new Set((routingConfig.tracks ?? []).map((t) => t.id));
        const busIds = new Set((routingConfig.buses ?? []).map((b) => b.id));
        for (const c of routingConfig.connections) {
          const { validSource, validDest } = checkRoutingConnection(c, trackIds, busIds);
          if (!validSource || !validDest) {
            console.warn('[routing.json] ignorierte Verbindung:', c, { validSource, validDest });
          }
        }
      }
    } catch (error) {
      console.error('Failed to load or parse routing.json:', error);
    }
  }

  /** F7: routing.json-Bus-Effekt auf die V2-Master-Kette anwenden. */
  private applyRoutingBusEffect(type: string, params?: Record<string, unknown>): void {
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    try {
      switch (type) {
        case 'masterMePreGain':
          if (num(params?.gain) !== undefined) this.v2LiveSink.setMasterGain(Math.pow(10, num(params!.gain)! / 20));
          break;
        case 'masterMeHighpass':
          // Haupt-EQ hat 10 SSOT-Bänder (shared/eqBands.ts) – Highpass wird als
          // Absenkung des Low-Shelf-Bands 0 approximiert (Routing.json-Kompatibilität).
          if (num(params?.frequency) !== undefined) this.v2LiveSink.setMasterEqBand(0, -6);
          break;
        case 'masterMeCompressor':
          this.v2LiveSink.setMasterMastering(
            num(params?.threshold) ?? -14,
            num(params?.ratio) ?? 3,
            1,
            0.98,
          );
          break;
        default:
          console.warn('[routing.json] unbekannter Bus-Effekt ignoriert:', type);
      }
    } catch (e) {
      console.warn('[routing.json] Bus-Effekt nicht anwendbar:', type, e);
    }
  }


  public adjustLatency(oneWayLatency: number) {
      // lookAhead is a property on Tone.context, not Transport
      Tone.context.lookAhead = oneWayLatency / 1000 + 0.05;
  }

  public setWorkletParam(name: string, value: number) {
    this.ensureInitialized();
    this.worklets.setWorkletParam(name, value);
  }

  /** Effekt-Engine (effectProcessor) steuern – Insert/Send. */
  private effectNode: AudioWorkletNode | null = null;

  /** Echtzeit-Dynamik (Kompressor + Gate + Dynamic EQ) als Master-Insert. */
  private dynamicsNode: AudioWorkletNode | null = null;
  /**
   * FEAT-P3-002: optionale DSP-Bausteine im hörbaren V2-Pfad. Die Defaults
   * kommen aus dem Preset-Schema (`core/dsp/dspPresets.ts`) — eine Quelle für
   * UI, Adapter und Persistenz (ein Test hält beide Seiten synchron).
   */
  private optionalModMatrix = (() => {
    const p = defaultOptionalDspPreset('mod-matrix');
    return { enabled: p.enabled, rate: p.params.rate, depth: p.params.depth };
  })();
  private optionalReverb = (() => {
    const p = defaultOptionalDspPreset('hq-reverb');
    return { enabled: p.enabled, mix: p.params.mix, decayS: p.params.decayS, damping: p.params.damping, sizeScale: p.params.sizeScale };
  })();

  /** Ist der Dynamik-Insert tatsächlich in der Master-Kette? */
  public isDynamicsInsertReady(): boolean {
    return this.worklets.isDynamicsInsertReady();
  }

  /**
   * Dynamik-Parameter setzen (Kompressor/Gate/Dynamic EQ).
   * Ohne `enabled: true` bleibt der Insert im Bypass (Signal unverändert).
   */
  public setDynamicsParams(params: DynamicsParams): void {
    this.worklets.setDynamicsParams(params);
  }

  /** Sample-genaue Dynamik-Parameter-Rampe (zipper-frei). */
  public automateDynamicsParam(
    param: 'threshold' | 'ratio' | 'makeup' | 'gateThreshold' | 'dynEqRange',
    value: number, rampTime = 0.02,
  ): void {
    this.automationCoalescer.push(`dynamics:${param}`, { type: 'automate', param, value, rampTime });
  }

  // ---------------------------------------------------------------------------
  // Granular-Engine (A-Klasse) + 6-Op-FM (DX7) – Worklet-Anbindung
  // ---------------------------------------------------------------------------
  private granularNode: AudioWorkletNode | null = null;
  private fm6Node: AudioWorkletNode | null = null;

  /** Granular-Source setzen (Float32Array wird als Kopie an das Worklet gepostet). */
  public loadGranularSource(buffer: Float32Array): void {
    this.worklets.loadGranularSource(buffer);
  }

  /** Granular-Parameter setzen. */
  public setGranularParams(p: {
    grainSize?: number; density?: number; position?: number; positionJitter?: number;
    pitch?: number; pitchJitter?: number; direction?: 1 | -1; freeze?: boolean; gain?: number;
  }): void {
    this.worklets.setGranularParams(p);
  }

  public isGranularReady(): boolean {
    return this.worklets.isGranularReady();
  }

  /** 6-Op-FM-Patch setzen. */
  public setFm6Patch(patch: unknown): void {
    this.worklets.setFm6Patch(patch);
  }

  /** DX7-SysEx (156-Byte-unpacked) laden und als Patch setzen. */
  public loadFm6Sysex(bytes: Uint8Array): void {
    this.worklets.loadFm6Sysex(bytes);
  }

  public fm6NoteOn(noteHz: number, velocity = 0.8): void {
    this.worklets.fm6NoteOn(noteHz, velocity);
  }

  public fm6NoteOff(noteHz: number): void {
    this.worklets.fm6NoteOff(noteHz);
  }

  public setFm6Gain(gain: number): void {
    this.worklets.setFm6Gain(gain);
  }

  public isFm6Ready(): boolean {
    return this.worklets.isFm6Ready();
  }

  // ---------------------------------------------------------------------------
  // Drum-Synth-Worklet + SFZ-Voice-Management (A-Klasse)
  // ---------------------------------------------------------------------------
  private drumSynthNode: AudioWorkletNode | null = null;

  /** Synthetische Drums triggern (kick/snare/hat). */
  public triggerDrumSynth(kind: 'kick' | 'snare' | 'hat'): void {
    this.worklets.triggerDrumSynth(kind);
  }

  public isDrumSynthReady(): boolean {
    return this.worklets.isDrumSynthReady();
  }

  // AUDIO-P1-002: SFZ-Voice-Management + Streaming-Cache in eigener Fassade.
  private readonly sfz = new SfzBridge({
    getSampleRate: () => this.ctx?.sampleRate ?? 48000,
    getSink: () => this.v2LiveSink,
  });

  /** SFZ-Instrument laden (Text + Sample-Buffer-Map) und als V2-Quelle registrieren. */
  public loadSfzInstrument(sfzText: string, sources: Record<string, Float32Array>, channel: TrackType = 'channel4'): string[] {
    return this.sfz.load(sfzText, sources, channel);
  }

  public sfzNoteOn(note: number, velocity = 100): void {
    this.captureLog.record(this.ctx?.currentTime ?? 0, 'note-on', this.sfz.channel, note, velocity / 127);
    this.sfz.noteOn(note, velocity);
  }

  public sfzNoteOff(note: number): void {
    this.captureLog.recordNoteOff(this.ctx?.currentTime ?? 0, this.sfz.channel, note);
    this.sfz.noteOff(note);
  }

  /** Legt dekomprimierte SFZ-Sample-Daten in den 64-MB-LRU-Cache. */
  public cacheSfzSample(key: string, data: Float32Array, bytes: number): void {
    this.sfz.cacheSample(key, data, bytes);
  }

  /** Holt gecachte SFZ-Sample-Daten (LRU-Reihenfolge wird aufgefrischt). */
  public getCachedSfzSample(key: string): Float32Array | undefined {
    return this.sfz.cachedSample(key);
  }

  /** Chunk-Plan für große SFZ-Samples (HTTP-Range + Worker-Decode). */
  public planSfzChunks(totalBytes: number, chunkBytes?: number) {
    return this.sfz.planChunks(totalBytes, chunkBytes);
  }

  /** P2-4: Ist der effectProcessor tatsächlich in die Master-Kette eingehängt? */
  public isEffectInsertReady(): boolean {
    return this.worklets.isEffectInsertReady();
  }

  public setEffectParam(p: { wet?: number; feedback?: number; rate?: number; depth?: number; bits?: number; sampleReduction?: number }) {
    this.ensureInitialized();
    this.worklets.setEffectParam(p);
  }

  /** Sample-genaue Effekt-Parameter-Rampe (effectProcessor automate). */
  public automateEffect(param: 'wet' | 'feedback' | 'depth', value: number, rampTime = 0.05) {
    this.automationCoalescer.push(`effect:${param}`, { type: 'automate', param, value, rampTime });
  }

  /** Sample-genaue DSP-Parameter-Rampe (dspProcessor automate). */
  public automateDsp(param: 'drive' | 'depth' | 'resonance' | 'phase', value: number, rampTime = 0.05) {
    this.automationCoalescer.push(`dsp:${param}`, { type: 'automate', param, value, rampTime });
  }

  /** Sample-genaue Mastering-Parameter-Rampe (masteringProcessor automate). */
  public automateMastering(param: 'threshold' | 'makeup' | 'ceiling', value: number, rampTime = 0.05) {
    this.automationCoalescer.push(`mastering:${param}`, { type: 'automate', param, value, rampTime });
  }

  /** Block-genaue EQ-Band-Gain-Rampe (eqProcessor automate, Band 0-11). */
  public automateEqBandGain(band: number, gainDb: number, rampTime = 0.05) {
    this.automationCoalescer.push(`eq:${band}`, { type: 'automate', param: 'bandGain', band, value: gainDb, rampTime });
  }

  /** Task 11: Mastering-Limiter/Kompression steuern (masteringProcessor). */
  public setMasteringParams(p: { threshold?: number; ratio?: number; knee?: number; attack?: number; release?: number; makeup?: number; ceiling?: number }) {
    this.ensureInitialized();
    this.worklets.setMasteringParams(p);
  }

  /** Task 10: DSP-Engine steuern (Phasenkorrektur, dynamisches Filter, Drive). */
  public setDspParam(p: { phase?: number; filterCutoff?: number; resonance?: number; depth?: number; drive?: number }) {
    this.ensureInitialized();
    this.worklets.setDspParam(p);
  }

  /**
   * DSP-P1-OVS-001: Oversampling des DSP-Saettigers (1 = aus/bit-identisch,
   * 2 = Default, 4). Wirkt im hörbaren V2-Pfad und im Legacy-DSP-Worklet; die
   * Zusatzlatenz erscheint in `getLatencyBudgetMs()` und wird per PDC ausgeglichen.
   */
  public setDspOversampling(factor: number): void {
    this.v2LiveSink.setMasterDspOversampling(factor);
    try {
      (this.dspNode as AudioWorkletNode | undefined)?.port?.postMessage({ oversampling: this.v2LiveSink.masterDspOversampling });
    } catch { /* Worklet noch nicht geladen */ }
  }

  /** Aktueller Oversampling-Faktor des DSP-Saettigers. */
  public getDspOversampling(): number {
    return this.v2LiveSink.masterDspOversampling;
  }

  // ---------------------------------------------------------------------------
  // FEAT-P3-002: optionale DSP-Bausteine (Mod-Matrix, HQ-Reverb, Quellen)
  // ---------------------------------------------------------------------------

  /** Modulations-Matrix (LFO → Master-Gain) im hörbaren V2-Pfad. */
  public setOptionalModMatrix(patch: { enabled?: boolean; rate?: number; depth?: number } = {}): void {
    // TODO 3.5 Lücke 2: kein Backend-Main-Gegenstück → nur Zustand, kein Monitor-Insert (Main = Backend).
    this.optionalModMatrix = { ...this.optionalModMatrix, ...patch };
  }

  /** HQ-Reverb (4-Leitungs-FDN) auf dem Master im hörbaren V2-Pfad. */
  public setOptionalReverb(patch: { enabled?: boolean; mix?: number; decayS?: number; damping?: number; sizeScale?: number } = {}): void {
    // TODO 3.5 Lücke 3: Master-Hall außerhalb Makro 3 hat kein Backend-Main-Gegenstück; effectMONK
    // erreicht Main über den Send-Return (`setMonitorSendEffect`). Nur Zustand, kein Monitor-Insert.
    this.optionalReverb = { ...this.optionalReverb, ...patch };
  }

  /** Aktueller Zustand der optionalen Bausteine (UI/Diagnose). */
  public getOptionalDspState(): {
    modMatrix: { enabled: boolean; rate: number; depth: number };
    reverb: { enabled: boolean; mix: number; decayS: number; damping: number; sizeScale: number };
  } {
    return { modMatrix: { ...this.optionalModMatrix }, reverb: { ...this.optionalReverb } };
  }

  /** Setzt eine optionale Synth-Quelle (Phase-Distortion / E-Piano) auf einen Kanal. */
  public setOptionalSynthVoice(
    channel: TrackType,
    voice: V2SynthVoice,
    freq = 440,
    opts: { amount?: number; modIndex?: number } = {},
  ): boolean {
    const f = Number.isFinite(freq) && freq > 0 ? Math.max(20, Math.min(20000, freq)) : 440;
    return this.v2LiveSink.setSynthSource(channel, f, voice, opts);
  }

  /** Stellt die Rollen-Default-Stimme eines Kanals wieder her („optional-voice“ aus). */
  public resetOptionalSynthVoice(channel: TrackType): boolean {
    const { freq, voice } = roleVoiceFor(channel);
    return this.v2LiveSink.setSynthSource(channel, freq, voice);
  }

  /**
   * Ein Haupt-EQ-Band (SSOT-Index 0…11, `shared/eqBands.ts`) im V2-Live-Pfad
   * setzen; die übrigen Bänder behalten ihren Stand (`master-eq-bands`).
   * Frequenz und Güte sind die SSOT-Werte; ungültiger Index → `false`.
   */
  public setEqBand(index: number, gainDb: number): boolean {
    this.ensureInitialized();
    return this.v2LiveSink.setMasterEqBand(index, gainDb);
  }

  /** Master-Lautstärke direkt in dB setzen (glatter Übergang). */
  public setMixChannelParam(target: 'master', value: number, rampSec = 0.02): void {
    if (target === 'master' && this.masterVolume) {
      const v = Number.isFinite(value) ? Math.max(-80, Math.min(12, value)) : -Infinity;
      this.lastMasterVolumeDb = v;
      this.masterVolume.volume.setTargetAtTime(v, Tone.now(), rampSec);
    }
  }

  /**
   * PREP-6: Callback zur nächsten vollen Taktgrenze des laufenden Transports
   * (Tempo-Map eingeschlossen); steht er, sofort. Main-Thread-Timer, also
   * genau auf einige Millisekunden, nicht sample-genau.
   */
  public scheduleAtNextBar(cb: () => void): void {
    const start = this.getTransportPosition();
    if (!start) { cb(); return; }
    const target = nextBarsBoundary(start.sixteenth, 1, start.segments);
    const stops = this.stopSerial;
    let last = start.sixteenth;
    const wait = (): void => {
      const pos = this.getTransportPosition();
      // STOP bzw. Neustart: der wartende Einsatz gehört zum alten Lauf und entfällt.
      if (!pos || stops !== this.stopSerial || pos.sixteenth < last - 1) return;
      last = pos.sixteenth;
      const ms = (sixteenthToSeconds(target, pos.segments) - sixteenthToSeconds(pos.sixteenth, pos.segments)) * 1000;
      if (ms <= 1) { cb(); return; }
      // Kurze Etappen: Tempowechsel während des Wartens verschieben die Taktgrenze.
      setTimeout(wait, Math.min(ms, 100));
    };
    wait();
  }

  /** M-2: Kanal weich auf MAIN faden (Fade-in zu Ziel-DB, Default 0 dB). */
  public fadeChannelToMain(track: TrackType, rampSec = 4, targetDb = 0): boolean {
    this.ensureInitialized();
    const g = this.channelStrip.gainNode(track);
    if (!g) return false;
    const v = Number.isFinite(targetDb) ? Math.max(-80, Math.min(12, targetDb)) : 0;
    try { g.volume.setTargetAtTime(v, Tone.now(), Math.max(0.05, rampSec)); return true; } catch { return false; }
  }

  /**
   * Stellt den per-Kanal-Gain/Pan für einen Track bereit (zwischenspeichert
   * die Tone-Nodes und verdrahtet sie auf den GLOBAL_MASTER-Bus).
   * #DJ: zusätzlich 3-Band-EQ (Low-Shelf → Peaking Mid → High-Shelf) inline.
   */
  private ensureChannelNode(track: TrackType): void {
    // Phase 9: reine Zustandsträger – die hörbare Verdrahtung (Gain/Pan/EQ)
    // läuft über den V2-Graph im v2LiveSink. Keine Tone-No-Op-Ketten mehr.
    // Die Knoten erzeugt `ChannelStripState` (Tone-Fabrik hereingereicht).
    this.channelStrip.ensure(track);
  }

  /**
   * DJ-Kanal-EQ Hi/Mid/Low in dB (−26…+6, 0 = Bypass; Betreiber 2026-12-15).
   * Hörbar im V2-Kanalzug (Worklet: Quelle → EQ → Filter → Fader) und im
   * V2-Studio-Spiegel; Rechnung `src/core/mixer/deskChannel.ts` wie Backend-Main.
   */
  /** #DJ: einzelnes Band des DJ-Kanal-EQ in dB; die anderen Bänder bleiben (Sollzustand im V2-Sink). */
  public setChannelEQ(track: TrackType, band: 'low' | 'mid' | 'high', gain: number): void {
    this.ensureInitialized();
    this.ensureChannelNode(track);
    this.channelStrip.setEq(track, band, gain);
    if (!(V2_CHANNELS as readonly string[]).includes(track)) return;
    const [low, mid, high] = this.v2LiveSink.getChannelEq(track as V2Channel);
    this.applyChannelEq(track as V2Channel, band === 'low' ? gain : low, band === 'mid' ? gain : mid, band === 'high' ? gain : high);
  }

  public setChannelEqBands(track: TrackType, low: number, mid: number, high: number): void {
    this.ensureInitialized();
    if (!(V2_CHANNELS as readonly string[]).includes(track)) return;
    this.applyChannelEq(track as V2Channel, low, mid, high);
  }

  private applyChannelEq(channel: V2Channel, low: number, mid: number, high: number): void {
    this.v2Studio.setChannelEq(channel, low, mid, high);
    this.v2LiveSink.setChannelEq(channel, low, mid, high);
  }

  /** #DJ: Master-Gain-Fader (0..1). */
  /**
   * TODO 3.5 (c): Master-Fader des Pults („Main-Out LEVEL", `desk.master`) ist wie am
   * Pioneer DJM der Main-Pegel. Backend-Main liest ihn aus dem Session-Pult und wendet ihn
   * nach dem Haupt-EQ vor dem Limiter an (`mainOutputGain`); der Monitor bildet dieselbe
   * Stufe nach (gleiche 5-ms-Rampe) statt ihn auf die eigene Summe zu legen. Wirksam für
   * Main/PA ist nur der im Session-Pult gespeicherte Wert (mixerMONK-Halter).
   */
  public setMasterVolume(gain01: number): void {
    this.ensureInitialized();
    const v = Number.isFinite(gain01) ? Math.max(0, Math.min(1.5, gain01)) : 0;
    this.v2LiveSink.setDeskMasterLevel(v);
  }

  /** Lokaler Summenpegel (dB) für Idle-Stille/`setMasterVolume`; neutral 0 dB (Pult-Master separat). */
  private lastMasterVolumeDb = 0;
  private idleSilent = false;

  /** P0-4: Silence-Gate – bei 0 aktiven Plugins wird der Master weich stummgeschaltet. */
  public setIdleSilence(silent: boolean): void {
    this.ensureInitialized();
    this.idleSilent = silent;
    if (!this.masterVolume) return;
    // Titel am Pult sind selbst eine Quelle: sonst verstummte die Musik, sobald jemand das letzte Plugin
    // ausschaltet oder die Verbindung neu aufgebaut wird (Testlauf 2026-12-23).
    const db = silent && this.titleTracks.size === 0 ? -Infinity : this.lastMasterVolumeDb;
    this.masterVolume.volume.setTargetAtTime(db, Tone.now(), 0.05);
  }

  /**
   * P0-2: Plugin in die Signalkette einspeisen (Aktivierung = Einspeisung).
   * Bekannte Audio-Quellen werden erst hier verdrahtet bzw. laut geschaltet.
   */
  public activatePlugin(id: string, _state: 'AUTO_AI' | 'PRO'): void {
    this.ensureInitialized();
    if (this.activePluginIds.has(id)) return;
    this.activePluginIds.add(id);
    this.idleDetector.activity(); // AM-E6-5: Plugin-Aktivierung = Audio-Aktivität
    this.setIdleSilence(false);
    const channels = pluginAudioChannels(id);
    if (channels.length > 0) {
      channels.forEach((ch) => {
        this.ensureChannelNode(ch);
        this.channelStrip.restoreToRememberedGain(ch);
      });
    }
    if (id === 'synthesizer' || id === 'instrument') {
      void this.ensureSynthGraph();
      try { this.itSynthGain?.gain.rampTo(1, 0.03); } catch { /* ignore */ }
    }
    if (id === 'mixer') {
      // mixerMONK ist die einzige MAIN-Einspeiseinstanz (D1): alle Kanalwege
      // bleiben hörbar, solange der Halter mixerMONK aktiv hat.
      ['channel1', 'channel2', 'channel3', 'channel4', 'channel5', 'channel6', 'channel7', 'channel8'].forEach((ch) => {
        this.ensureChannelNode(ch as TrackType);
      });
    }
  }

  /**
   * P0-2: Plugin aus der Signalkette nehmen. MAIN-verbundene Quellen werden
   * sanft (Gain-Rampe auf -∞) stummgeschaltet (D2-hybrid); der Graph bleibt
   * für schnelles Re-Activate bestehen. Bei 0 aktiven Plugins greift das
   * Silence-Gate zusätzlich.
   */
  public deactivatePlugin(id: string): void {
    this.ensureInitialized();
    this.activePluginIds.delete(id);
    const channels = pluginAudioChannels(id);
    channels.forEach((ch) => {
      this.channelStrip.muteAndRemember(ch);
    });
    if (id === 'synthesizer' || id === 'instrument') {
      try { this.itSynthGain?.gain.rampTo(0.0001, 0.05); } catch { /* ignore */ }
      this.allNotesOffItSynth();
      this.noteOffWorklet();
    }
    // NEW-D1-2: mixerMONK ist die einzige MAIN-Einspeisung. Schaltet der
    // Halter mixerMONK OFF, stoppen Main-Ausgabe + MainClock.
    if (id === 'mixer') this.stopMainAndClock();
    this.setIdleSilence(this.activePluginIds.size === 0);
    // AM-E6-5: keine aktiven Plugins mehr → Idle-Timer für Context-Suspend starten.
    if (this.activePluginIds.size === 0) this.idleDetector.arm();
    else this.idleDetector.activity();
  }

  /** NEW-D1-2: Main-Ausgabe stummschalten und Transport-Clock stoppen. */
  public stopMainAndClock(): void {
    try { Tone.Transport.stop(); } catch { /* Transport nicht initialisiert */ }
    try { this.masterVolume?.volume.rampTo(-Infinity, 0.05); } catch { /* ignore */ }
  }

  public isPluginActive(id: string): boolean {
    return this.activePluginIds.has(id);
  }

  public getActivePluginIds(): string[] {
    return [...this.activePluginIds];
  }

  /** Echtes Kanal-Gain (Fader): volume 0..1 → dB. */
  public setChannelGain(track: TrackType, gain01: number): void {
    this.ensureInitialized();
    this.ensureChannelNode(track);
    this.channelStrip.rampGainLinear(track, gain01);
  }

  /** Echtes Kanal-Pan: -1..1 (Tone.Panner). */
  public setChannelPan(track: TrackType, pan: number): void {
    this.ensureInitialized();
    this.ensureChannelNode(track);
    this.channelStrip.setPan(track, pan);
  }

  /** FX-Send-Level pro Kanal (post-fader, 0..1). */
  public setChannelSend(track: TrackType, amount: number): void {
    this.ensureInitialized();
    this.ensureChannelNode(track);
    this.channelStrip.setSend(track, amount);
    // TODO 2.1: Post-Fader-Send auf den FX-Send-Bus des V2-Monitors (wie Backend-Main).
    if ((V2_CHANNELS as readonly string[]).includes(track)) this.v2LiveSink.setChannelSend(track as V2Channel, amount);
  }

  /**
   * DJ-Kanalfilter: -1..1 (links Tiefpass, rechts Hochpass, Mitte = Bypass).
   * Wirkt im V2-Kanalzug (Worklet: Quelle → Filter → Fader/Cue) und im
   * V2-Studio-Spiegel; Kurve/Koeffizienten: `src/core/dsp/djChannelFilter.ts`.
   */
  public setChannelFilter(track: TrackType, value: number): void {
    this.ensureInitialized();
    if (!(V2_CHANNELS as readonly string[]).includes(track)) return;
    const channel = track as V2Channel;
    this.v2Studio.setFilter(channel, value);
    this.v2LiveSink.setChannelFilter(channel, value);
  }

  // ==================== MAKRO-METHODEN ====================

  /**
   * Macro 1: Filter über die Summe (Master Lowpass/Highpass für Transitions)
   * Wendet DJ-Style Filter (-1..1) auf den MASTER-Bus an
   */
  public setMasterFilter(value: number): void {
    this.ensureInitialized();
    if (!this.masterVolume) return;
    // TODO 3.5 (b): Makro 1 mit derselben Rechnung wie Backend-Main (`SmoothedSwitchFilter`
    // + `filterMacro`, Stufe `MacroFilterNode`) statt über DSP-Tiefpass/Master-Hochpass.
    this.v2LiveSink.setMasterMacroFilter(value);
  }

  /** TODO 3.5 (a): dspMONK je Quelle aus dem Session-Stand (`monitorSourceDspState`). */
  public setMonitorSourceDsp(state: { active: boolean; params: Record<string, unknown>; epoch: string }): void {
    this.v2LiveSink.setSourceDsp(state.active, state.params, state.epoch);
  }
  /** TODO 2.1: effectMONK-Send-Zustand aus der Session (`monitorSendEffectState`). */
  public setMonitorSendEffect(state: { active: boolean; params: Record<string, unknown>; sourceSends: number[] }): void {
    this.v2LiveSink.setSendEffect(state.active, state.params, state.sourceSends);
  }

  /** TODO 3.5 Lücke 5: spatialMONK-Return aus der Session (`monitorSpatialReturnState`). */
  public setMonitorSpatialReturn(state: { active: boolean; pan: number; width: number; sourceSends: number[] }): void {
    this.v2LiveSink.setSpatialReturn(state.active, state.pan, state.width, state.sourceSends);
  }

  /** TODO 3.5: Backend-Main-Limiter im lokalen Monitor nachbilden (masterMONK aktiv + `backendMain`). */
  public setMonitorMasterLimiter(pluginActive: boolean, parameters: unknown, makeupDb = 0): void {
    this.v2LiveSink.setMasterLimiter(pluginActive, parameters, makeupDb);
  }

  public setMasterEffectLevel(level: number): void {
    this.ensureInitialized();
    // TODO 2.1: Makro 2 skaliert wie im Backend-Main nur die Pult-Sends (kein Master-Insert).
    this.v2LiveSink.setSendMacro(fxMacroWet(level));
  }

  /**
   * Macro 3: Build-up (Hochpass + Hall)
   * Wendet Riser-Effekt für Track-Transitions an
   */
  public applyBuildUp(apply: boolean): void {
    this.ensureInitialized();
    if (apply) {
      // Hochpass + Hall für Build-up
      const r = BUILD_UP_REVERB, f = BUILD_UP_FX;
      this.v2LiveSink.setMasterReverb(true, r.mix, r.decayS, r.damping, r.sizeScale);
      this.v2LiveSink.setMasterFx(f.wet, f.feedback, f.rate, f.depth);
    } else {
      // TODO 3.5 Lücke 3: aus = bitgleicher Bypass wie Backend-Main (vorher blieb Wet 0,2 stehen).
      this.v2LiveSink.setMasterReverb(false, 0, 0, 0, 1);
      this.v2LiveSink.setMasterFx(0, 0, 0, 0);
    }
  }

  /** Setzt die Drum-Kanal-Namen, die das Mischpult anzeigen soll. */
  public getChannelStripInfo(): { stop: TrackType; name: string; color: string }[] {
    return [
      { stop: 'channel1', name: 'KICK',   color: 'bg-rose-500' },
      { stop: 'channel2', name: 'HAT',    color: 'bg-amber-400' },
      { stop: 'channel3', name: 'CLAP',   color: 'bg-sky-500' },
      { stop: 'channel4', name: 'SAMPLE', color: 'bg-purple-500' },
      { stop: 'channel5', name: 'SAMPLE', color: 'bg-emerald-500' },
      { stop: 'channel6', name: 'SAMPLE', color: 'bg-orange-500' },
      { stop: 'channel7', name: 'BASS',   color: 'bg-cyan-500' },
      { stop: 'channel8', name: 'LEAD',   color: 'bg-fuchsia-500' },
    ];
  }

  // --- Drum-Kits: maschinengetreue Presets (808/909/606/707/CR-78/Linn/DMX/Drumtraks) ---
  private activeDrumKitId = 'tr-808';

  public setDrumKit(kitId: string) {
    this.ensureInitialized();
    const kit = getDrumKit(kitId) ?? getDrumKit('tr-808')!;
    this.activeDrumKitId = kit.id;

    const kick = kit.sounds.find((s) => s.type === 'kick');
    const hat = kit.sounds.find((s) => s.type === 'hat');
    const clap = kit.sounds.find((s) => s.type === 'clap') ?? kit.sounds.find((s) => s.type === 'snare');

    // Phase 9: Drum-Kit-Parameter als V2-Synth-Sources übernehmen (kick/hat/clap).
    if (kick) this.v2LiveSink.setSynthSource('channel1', 50, 'kick');
    if (hat) this.v2LiveSink.setSynthSource('channel2', hat.noiseFilter ?? 6000, 'hat');
    if (clap) this.v2LiveSink.setSynthSource('channel3', clap.noiseFilter ?? 1200, 'clap');
  }

  public getActiveDrumKitId(): string {
    return this.activeDrumKitId;
  }

  public listDrumKits() {
    return DRUM_KITS.map((k) => ({ id: k.id, name: k.name, origin: k.origin, year: k.year, sounds: k.sounds.map((s) => s.name) }));
  }

  // --- WebAudio BufferSource-Drum-Renderer ---
  // Jeder Drum-Sound wird einmalig per OfflineAudioContext in einen AudioBuffer
  // gerendert und dann sample-genau über AudioBufferSourceNode abgespielt.
  private drumBufferCache = new Map<string, AudioBuffer>();
  private drumBufferPromises = new Map<string, Promise<AudioBuffer | null>>();
  // Deterministische Noise-Quelle für Drum-Render (kein Math.random im
  // Audio-/Offline-Pfad -> reproduzierbare Bounces, Null-Test-stabil).
  private noiseRandom = createSeededRandom(0xA11CE5EED);

  /** Spielt einen einzelnen Drum-Sound eines Kits (Preview/Pads) via BufferSource. */
  public async triggerDrumSound(kitId: string, soundId: string, velocity = 1, capture: 'drum-pad' | 'drum-step' | null = 'drum-pad') {
    // IDEA-2026-10-07-A-F1: Eingabezeit VOR dem (ggf. asynchronen) Rendern
    // festhalten. Flam/Roll-Nachschläge übergeben `null` (kein eigener Step).
    if (capture) this.recordDrumCapture(kitId, soundId, velocity, capture);
    await this.ensureInitialized();
    const key = `${kitId}:${soundId}`;

    let buffer = this.drumBufferCache.get(key);
    if (!buffer) {
      const sound = getDrumSound(kitId, soundId);
      if (!sound) return;

      // Laufenden Render teilen (kein Doppel-Render bei schnellem Klicken).
      let pending = this.drumBufferPromises.get(key);
      if (!pending) {
        pending = this.renderDrumBuffer(sound);
        this.drumBufferPromises.set(key, pending);
      }
      try {
        buffer = (await pending) ?? undefined;
      } finally {
        this.drumBufferPromises.delete(key);
      }
      if (buffer) this.drumBufferCache.set(key, buffer);
    }

    if (!buffer || !this.ctx) return;

    // Der frühere Weg hing an einem Tone-Kanalknoten ohne Verbindung zum Ausgang – das Kit
    // war stumm. Jetzt spielt es mehrstimmig im V2-Sink auf dem Bus des drumsamplerMONK.
    const drum = buffer;
    await this.playSourceOneShot(SOURCE_CHANNEL.drumsampler, `drum:${key}`, () => new Float32Array(drum.getChannelData(0)), drum.sampleRate, velocity);
  }

  /** Quell-Plugins spielt nur der Mixer-Halter oder wer die Quelle liefert; ein Titel auf dem Bus hat Vorrang. */
  private canPlaySource(bus: TrackType): boolean {
    return (this.monitor.isMainHolderActive() || this.backendMainSourceChannels.has(bus)) && !this.titleTracks.has(bus);
  }

  /** Mehrstimmiger Einzelklang auf dem Bus eines Quell-Plugins. */
  private async playSourceOneShot(bus: TrackType, id: string, data: () => Float32Array, sampleRate: number, velocity: number): Promise<void> {
    if (!this.canPlaySource(bus) || !(await this.connectV2LiveOutput())) return;
    this.v2LiveSink.playOneShot(bus, id, data, sampleRate, Math.max(0, Math.min(1.5, velocity)));
  }

  /** Pad mit eigenem Klang: mehrstimmig und mit Anschlagstärke auf dem Bus des Plugins (mono). */
  public async playPadSample(bus: TrackType, url: string, velocity = 1): Promise<void> {
    if (!this.canPlaySource(bus)) return;
    this.captureLog.record(this.ctx?.currentTime ?? 0, 'trigger', bus, -1, velocity);
    const buffer = (await this.getMusicBuffer(url)).get?.() as AudioBuffer | undefined;
    if (!buffer) return;
    await this.playSourceOneShot(bus, `pad:${url}`, () => {
      const mono = new Float32Array(buffer.getChannelData(0));
      if (buffer.numberOfChannels > 1) {
        const right = buffer.getChannelData(1);
        for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] + right[i]) * 0.5;
      }
      return mono;
    }, buffer.sampleRate, velocity);
  }

  /** Rendert einen Drum-Sound (AUDIO-P1-002: Logik in `src/audio/drumRender.ts`). */
  private async renderDrumBuffer(sound: DrumSoundPreset): Promise<AudioBuffer | null> {
    return renderDrumBufferImpl(sound, this.ctx?.sampleRate || 48000, {
      random: this.noiseRandom,
      createBuffer: (length, sampleRate) => (this.ctx ? this.ctx.createBuffer(1, length, sampleRate) : null),
    });
  }

  /**
   * P9: Echt-Verdrahtung des eqMONK-Equalizers an die Audio-Kette.
   * Sendet alle Bänder 1:1 an den eqProcessor-Worklet (echte Biquads)
   * und spiegelt sie zusätzlich auf die Tone-Filter-Kette (Fallback,
   * falls das Worklet nicht geladen werden konnte).
   */
  public updateToneShiftEQ(params: any) {
    this.ensureInitialized();
    const rawBands: any[] = params?.bands ?? [];
    if (!Array.isArray(rawBands)) return;

    // Immer genau die SSOT-Bänder (shared/eqBands.ts) – fehlende Bänder
    // werden flach (0 dB), damit kein veralteter Filter-Zustand bleibt.
    // AUDIT-2026-12-02: vorher eine eigene Frequenzliste (30…16000 Hz), und eine
    // 36-Band-Oberfläche lieferte hier nur ihre ersten 12 Bänder (20–200 Hz).
    const bands = EQ_BANDS.map((d, i) => {
      const b = rawBands[i] ?? {};
      const gain = Number(b.gain ?? 0);
      const freq = Number(b.freq ?? d.freq);
      const q = Number(b.q ?? d.q);
      const type = (b.type as string) ?? d.type;
      return { freq: Number.isFinite(freq) ? freq : d.freq, gain: Number.isFinite(gain) ? gain : 0, q: Number.isFinite(q) ? q : d.q, type };
    });

    // TODO 2.4 A2: Der Main-Anteil im lokalen Monitor bekommt den Haupt-EQ mit
    // denselben SSOT-Bändern wie die PA (Cue-Anteil bleibt ohne EQ). Frequenz,
    // Güte und Typ kommen dort aus `shared/eqBands.ts`; gesendet werden nur Gains.
    // TODO 2.4 B3: Vorpegel des eqMONK (dB, ≤ 0); fehlend = 0 dB.
    // TODO 2.4 C2: Typ/Steilheit je Band nur, wenn ausdrücklich mitgegeben
    // (`types`/`slopes`, z. B. eqMONK); Presets mit `bands[].type` ändern sie nicht.
    this.v2LiveSink.setMasterEqBands(
      bands.map((b) => b.gain),
      sanitizeEqPreampDb(params?.preampDb),
      Array.isArray(params?.types) ? params.types : undefined,
      Array.isArray(params?.slopes) ? params.slopes : undefined,
      // TODO 2.4 C3: Kanalmodus je Band (eqMONK `channels`), sonst unverändert.
      Array.isArray(params?.channels) ? params.channels : undefined,
      // TODO 2.4 C4: Entwurf der Glocken (eqMONK `design`), sonst unverändert.
      params?.design === 'matched' || params?.design === 'rbj' ? params.design : undefined,
    );
  }
  /** TODO 2.4 C1: pegelgleicher A/B-Vergleich bzw. Delta-Solo im lokalen Monitor. */
  public setEqCompare(gainDb: number, deltaSolo: boolean): void {
    this.ensureInitialized();
    this.v2LiveSink.setMasterEqCompare(gainDb, deltaSolo);
  }
  /** TODO J6: pegelgleicher A/B des masterMONK im lokalen Monitor (A = Bypass). */
  public setMasterCompare(bypass: boolean, gainDb: number): void {
    this.ensureInitialized();
    this.v2LiveSink.setMasterCompare(bypass, gainDb);
  }
  public updateMasterMe(params: any) {
    this.ensureInitialized();
    // Phase 9: Mastering-Parameter in die V2-Master-Kette spiegeln.
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    // TODO 3.5 Lücke 4: kein lokaler Master-Gain mehr aus `input_gain` – der Master-Gain kommt
    // allein aus `backendMain` (gemeinsame Quelle `backendMainMasterGain`, nach dem EQ).
    this.v2LiveSink.setMasterMastering(
      num(params?.threshold) ?? -14,
      num(params?.ratio) ?? 3,
      num(params?.makeup) ?? 1,
      num(params?.ceiling) ?? 0.98,
    );
  }

  /** Vereinfachte Effekt-Schnittstelle (Kompatibilität) – reicht an den Worklet weiter. */
  public setEffectParams(p: {
    type?: string; wet?: number; power?: boolean;
    feedback?: number; rate?: number; depth?: number; bits?: number; sampleReduction?: number; drive?: number;
  }) {
    this.ensureInitialized();
    this.setEffectParam({
      wet: p.wet,
      feedback: p.feedback,
      rate: p.rate,
      depth: p.depth,
      bits: p.bits,
      sampleReduction: p.sampleReduction,
    });
    // Drive (Sättigung) läuft über den DSP-Prozessor.
    if (typeof p.drive === 'number') this.setDspParam({ drive: p.drive });
  }

  public setOnBeatCallback(callback: (step: number) => void) {
    this.onBeatCallback = callback;
  }

  public syncClock(pingTime: number, pongTime: number) {
      this.clockSync.handlePong(pongTime, pingTime);
      const drift = this.pll.update(pongTime - pingTime);
      Tone.Transport.seconds += drift;
  }

  // ------------------------------------------------------------------ //
  //  Freie Eingangswahl des Pults (Betreiber 2026-12-22)               //
  // ------------------------------------------------------------------ //
  /** Quellbusse, auf denen gerade ein Bibliothekstitel statt des Plugins liegt. */
  private readonly titleTracks = new Set<TrackType>();
  /** Quellbusse, die auf irgendeinem Pultkanal liegen. */
  private deskTracks: ReadonlySet<TrackType> = new Set<TrackType>(V2_CHANNELS);
  /** Sample des Plugins, solange ein Titel seinen Bus benutzt. */
  private readonly parkedSampleUrl = new Map<TrackType, string | null>();
  private previewTrack: TrackType | null = null;
  /** Sample, das ein Plugin gerade auf seinen Bus lädt. */
  private readonly pendingSampleUrl = new Map<TrackType, string | null>();
  /** Mit ▶ am Kanalzug gestartete Titel: Startzeit (Audio-Uhr) und Dauer in Sekunden. */
  private readonly stripRuns = new Map<TrackType, { at: number; duration: number }>();
  /** Laufende Startnummer je Bus: ■ verwirft auch einen noch ausstehenden Start. */
  private readonly stripStart = new Map<TrackType, number>();
  /** Zählt STOPs: was davor angefordert wurde, startet danach nicht mehr. */
  private stopSerial = 0;

  /** Belegung vom Pult: Titel-Busse gehören dem Titel (Trigger des Plugins schweigen dort). */
  public setDeskRouting(used: readonly TrackType[], titles: readonly TrackType[]): void {
    this.deskTracks = new Set(used);
    if (this.previewTrack && this.deskTracks.has(this.previewTrack)) this.stopPreview();
    if (titles.length !== this.titleTracks.size || titles.some((t) => !this.titleTracks.has(t))) this.v2LiveSink.setTitleChannels(titles);
    for (const track of titles) {
      if (this.titleTracks.has(track)) continue;
      // Lädt das Plugin gerade noch, wartet dieses Sample – nicht das vorherige.
      this.parkedSampleUrl.set(track, this.pendingSampleUrl.has(track) ? this.pendingSampleUrl.get(track) ?? null : this.trackSampleUrl[track] ?? null);
      this.titleTracks.add(track);
      if (this.idleSilent && this.titleTracks.size === 1) this.setIdleSilence(true);
      this.dropTrackSample(track);
    }
    for (const track of [...this.titleTracks]) {
      if (titles.includes(track)) continue;
      this.titleTracks.delete(track);
      if (this.idleSilent && this.titleTracks.size === 0) this.setIdleSilence(true);
      this.dropTrackSample(track);
      const parked = this.parkedSampleUrl.get(track) ?? null;
      this.parkedSampleUrl.delete(track);
      if (parked) void this.loadTrackSample(track, parked).catch((e) => console.warn('[pult] Sample des Plugins nicht wiederhergestellt:', e));
    }
  }

  private dropTrackSample(track: TrackType): void {
    this.titleLoad.set(track, (this.titleLoad.get(track) ?? 0) + 1);
    this.stripRuns.delete(track);
    this.v2LiveSink.stopSample(track);
    this.v2LiveSink.clearChannelSample(track);
    void this.samplePreview.loadTrackSample(track, null);
    this.rebindDecks(track);
  }

  /** Laufende Ladenummer je Bus: ein verspätet dekodierter Titel landet nie auf einem fremden Bus. */
  private readonly titleLoad = new Map<TrackType, number>();

  /** Titel auf einen Pultkanal laden (Bus ist über `setDeskRouting` als Titel-Bus belegt). */
  public async loadTitle(track: TrackType, url: string): Promise<boolean> {
    if (!this.titleTracks.has(track) || !this.canLoadTrack(track)) return false;
    const load = (this.titleLoad.get(track) ?? 0) + 1;
    this.titleLoad.set(track, load);
    this.titlesLoading += 1;
    try {
      // Erst dekodieren (Cache), dann prüfen, ob der Bus noch diesem Titel gehört.
      await this.getMusicBuffer(url);
      if (this.titleLoad.get(track) !== load || !this.titleTracks.has(track)) return false;
      this.stripRuns.delete(track);
      await this.samplePreview.loadTrackSample(track, url);
      if (this.titleLoad.get(track) !== load) return false;
      this.rebindDecks(track);
      return true;
    } finally {
      this.titlesLoading -= 1;
      // Ein Titel belegt dekodiert gut 20 MB je Minute: was auf keinem Kanal mehr liegt, wird frei.
      if (this.titlesLoading === 0) this.musicBuffers.keepOnly(new Set([...Object.values(this.trackSampleUrl), ...this.parkedSampleUrl.values()]), (b) => (b.get()?.duration ?? 0) > 60);
    }
  }

  /** Was der Titel eines Busses gerade tut: Deck-Stimme oder ▶ am Kanalzug, Stelle in Sekunden. */
  public deskTitleState(track: TrackType): { playing: boolean; position: number; rate: number; deck?: 0 | 1 } {
    const run = this.stripRuns.get(track);
    const side = (['L', 'R'] as const).find((d) => this.deckBindings[d]?.track === track && this.deckPlayers[d].hasVoice());
    if (side && (!run || this.deckPlayers[side].getState().playing)) {
      const st = this.deckPlayers[side].getState();
      return { playing: st.playing, position: this.deckPlayers[side].getPosition(), rate: st.rate, deck: side === 'L' ? 0 : 1 };
    }
    const position = run ? Math.max(0, (this.v2LiveSink.getAudioContext()?.currentTime ?? 0) - run.at) : 0;
    return run && position < run.duration ? { playing: true, position, rate: 1 } : { playing: false, position: 0, rate: 1 };
  }

  private titlesLoading = 0;
  /** Dekodierter Titel auf einem Bus (Analyse ohne zweites Laden). */
  public decodedTitle(track: TrackType): AudioBuffer | null {
    return this.samplePlayers[track]?.buffer?.get?.() ?? null;
  }

  /**
   * Ein Titel bekommt einen anderen Bus (jemand schaltet die Quelle ein, deren Bus er
   * geliehen hat). Merkt vor dem Wechsel, was von ihm läuft; die zurückgegebene Funktion
   * spielt nach dem Laden auf dem neuen Bus an derselben Stelle weiter.
   */
  public carryTitle(from: TrackType): (to: TrackType) => void {
    const now = () => this.v2LiveSink.getAudioContext()?.currentTime ?? 0;
    const at = now(), stops = this.stopSerial;
    const run = this.stripRuns.get(from);
    const decks = (['L', 'R'] as const).filter((side) => this.deckBindings[side]?.track === from).map((side) => {
      const st = this.deckPlayers[side].getState();
      return { side, playing: st.playing, position: this.deckPlayers[side].getPosition(), rate: st.rate, cue: st.cuePoint,
        hotCues: st.hotCues.map((h) => ({ ...h })), loop: st.currentLoop ? { ...st.currentLoop } : null };
    });
    return (to) => {
      const alive = stops === this.stopSerial;
      const gone = Math.max(0, now() - at);
      if (alive && run && at + gone - run.at < run.duration) {
        this.stripRuns.set(to, run);
        this.v2LiveSink.startDeckSample(to, { offset: now() - run.at, rate: 1, loop: null });
      }
      for (const d of decks) {
        if (!this.bindDeck(d.side, to)) continue;
        const deck = this.deckPlayers[d.side];
        deck.setCuePoint(d.cue);
        for (const h of d.hotCues) deck.setHotCue(h.label.charCodeAt(0) - 65, h.position);
        deck.restoreLoop(d.loop);
        deck.seek(d.position + (d.playing && !d.loop?.enabled ? gone * d.rate : 0));
        if (d.playing && alive) deck.play();
      }
    };
  }

  /** ▶ am Pultkanal: spielt, was dort liegt (Titel oder Plugin). */
  public triggerDesk(track: TrackType, velocity = 1): void {
    if (!this.titleTracks.has(track)) { this.triggerEvent(track, velocity); return; }
    if (!this.trackSampleUrl[track]) return;
    // Liegt der Titel auf einem Deck, spielt das Deck: eine Wiedergabe, die ▶/❚❚, CUE und ■ gemeinsam steuern.
    const side = (['L', 'R'] as const).find((d) => this.deckBindings[d]?.track === track && this.deckPlayers[d].hasVoice());
    if (side) { this.deckPlayers[side].play(); return; }
    const stops = this.stopSerial, run = (this.stripStart.get(track) ?? 0) + 1;
    this.stripStart.set(track, run);
    void this.connectV2LiveOutput().then((ok) => {
      if (!ok || stops !== this.stopSerial || this.stripStart.get(track) !== run || !this.titleTracks.has(track)) return;
      this.triggerBus(track, velocity);
      const duration = this.samplePlayers[track]?.buffer?.get?.()?.duration ?? 0;
      this.stripRuns.set(track, { at: this.v2LiveSink.getAudioContext()?.currentTime ?? 0, duration });
    });
  }

  /** ■ am Pultkanal: Titel/Sample dieses Kanals und ein dort laufendes Deck anhalten. */
  public stopDesk(track: TrackType): void {
    if (!this.monitor.isMainHolderActive()) return;
    this.haltTitle(track);
  }

  private haltTitle(track: TrackType): void {
    this.stripRuns.delete(track);
    this.stripStart.set(track, (this.stripStart.get(track) ?? 0) + 1);
    this.v2LiveSink.stopSample(track);
    for (const side of ['L', 'R'] as const) {
      if (this.deckBindings[side]?.track === track && this.deckPlayers[side].getState().playing) this.deckPlayers[side].pause();
    }
  }

  /** Liegt auf dem Bus ein Bibliothekstitel? */
  public isTitleTrack(track: TrackType): boolean { return this.titleTracks.has(track); }

  /** URL des ersten geladenen Titels am Pult (Offline-Bounce). */
  public firstTitleUrl(): string | null {
    for (const track of this.titleTracks) if (this.trackSampleUrl[track]) return this.trackSampleUrl[track];
    return null;
  }

  private rebindDecks(track: TrackType): void {
    for (const side of ['L', 'R'] as const) {
      if (this.deckBindings[side]?.track === track) this.bindDeck(side, track);
    }
  }

  public triggerEvent(track: TrackType, velocity: number = 1.0, rate = 1) {
    if (this.titleTracks.has(track)) return;
    this.triggerBus(track, velocity, rate);
  }

  private triggerBus(track: TrackType, velocity: number, rate = 1): void {
    // DJ or the authority-fenced R10 contributor may render this local source.
    if (!this.monitor.isMainHolderActive() && !this.backendMainSourceChannels.has(track)) return;
    this.captureLog.record(this.ctx?.currentTime ?? 0, 'trigger', track, -1, velocity);
    // AUDIO-P0-003/Phase 9: Trigger hörbar in den V2-Sink leiten.
    const player = this.samplePlayers[track];
    const buffer = player?.buffer?.get?.();
    if (buffer && buffer.numberOfChannels > 0) {
      // RT-AUDIT-P1-010: KEIN Sample-Versand pro Schlag. Das Sample liegt seit
      // dem Laden im Pool des Sinks; `bridgeAudioBufferToV2` ist zwischen-
      // gespeichert und sendet bei unverändertem Sample nichts. Nur wenn die
      // Kanal-Zuordnung zwischenzeitlich wechselte (z. B. Hörprobe auf dem
      // Kanal) geht eine kleine `sample-assign`-Nachricht raus, und nur bei
      // neuem Prozessor ohne dieses Sample einmalig die Daten (per Transfer).
      this.bridgeAudioBufferToV2(track, buffer);
      this.v2LiveSink.triggerSample(track, { loop: false, rate, offset: 0 });
    } else {
      this.v2LiveSink.synthTrigger(track, Math.max(0.2, Math.min(1, velocity)));
    }
  }

  // ------------------------------------------------------------------ //
  //  Deck Player (DJ-Decks: unabhängige Abspielköpfe pro Deck)         //
  // ------------------------------------------------------------------ //

  /** Gibt den DeckPlayer für die Seite zurück ('L' oder 'R'). */
  public getDeckPlayer(side: 'L' | 'R'): DeckPlayer {
    return this.deckPlayers[side];
  }

  /**
   * Hörbare Stimme eines Decks: die eigene Deck-Stimme im V2-Sink (D1), in
   * den Kanalzug seines Kanals gemischt – getrennt von der Kanal-Sample-Stimme
   * (Sequenzer/Pads) und vom anderen Deck.
   * Damit läuft das Deck durch denselben Kanalzug, Monitor und Backend-Main
   * wie jede andere Quelle; es gibt keinen zweiten Ausgangspfad. Alle Befehle
   * gehen über den Nachrichtenport, damit Start/Rate/Loop geordnet ankommen.
   * Starten darf nur, wer auch `triggerEvent` darf (Main-Halter bzw.
   * attestierte R10-Quelle dieses Kanals).
   */
  private makeDeckVoice(track: TrackType, side: 'L' | 'R'): DeckVoice {
    const deck: 0 | 1 = side === 'L' ? 0 : 1;
    return {
      now: () => this.v2LiveSink.getAudioContext()?.currentTime ?? Tone.now(),
      start: (offset, rate, loop) => {
        if (!this.monitor.isMainHolderActive() && !this.backendMainSourceChannels.has(track)) return false;
        const buffer = this.samplePlayers[track]?.buffer?.get?.();
        if (!buffer || buffer.numberOfChannels === 0) return false;
        // Kanal-Zuordnung sicherstellen (zwischengespeichert, sendet nur bei Wechsel).
        this.bridgeAudioBufferToV2(track, buffer);
        return this.v2LiveSink.startDeckSample(track, { offset, rate, loop }, deck);
      },
      stop: () => { this.v2LiveSink.stopDeckSample(track, deck); },
      setRate: (rate) => { this.v2LiveSink.setSampleRate(track, rate, deck); },
      setLoop: (loop) => { this.v2LiveSink.setSampleLoop(track, loop, deck); },
      setKeyLock: (on) => { this.v2LiveSink.setSampleKeyLock(track, on, deck); },
    };
  }

  /**
   * Bindet ein Deck an den Titel, der auf `track` geladen ist. Gleicher Kanal
   * mit gleichem Sample ist ein No-op (CUE/Hot Cues bleiben); ein neuer Titel
   * lädt das Deck neu. Ohne geladenes Sample bleibt das Deck getrennt, folgt
   * dem Kanal aber weiter: sobald loadTrackSample dort fertig ist, bindet es.
   * @returns ob das Deck jetzt einen abspielbaren Titel hat.
   */
  public bindDeck(side: 'L' | 'R', track: TrackType | null): boolean {
    const deck = this.deckPlayers[side];
    const buffer = track ? this.samplePlayers[track]?.buffer?.get?.() ?? null : null;
    if (!track || !buffer || buffer.numberOfChannels === 0) {
      this.deckBindings[side] = track ? { track, buffer: null } : null;
      deck.setVoice(null);
      return false;
    }
    const bound = this.deckBindings[side];
    if (bound && bound.track === track && bound.buffer === buffer) return true;
    this.deckBindings[side] = { track, buffer };
    // Erst die Stimme (stoppt die alte), dann laden: die Lade-Meldung an die
    // Oberfläche sieht so schon ein abspielbares Deck.
    deck.setVoice(this.makeDeckVoice(track, side));
    void deck.loadSample(buffer, track);
    return true;
  }

  /** Lädt ein Sample in den Deck-Player (links/rechts) über dessen Kanal. */
  public async loadDeckSample(side: 'L' | 'R', buffer: AudioBuffer, trackType: TrackType): Promise<void> {
    // Das Sample muss im Kanal liegen, sonst hört man das Deck nicht: Der
    // Kanal ist die einzige hörbare Stimme. Fremde Buffer werden deshalb nur
    // angezeigt, bis der Titel über loadTrackSample auf dem Kanal liegt.
    if (this.samplePlayers[trackType]?.buffer?.get?.() === buffer) {
      this.bindDeck(side, trackType);
      return;
    }
    this.deckBindings[side] = null;
    this.deckPlayers[side].setVoice(null);
    await this.deckPlayers[side].loadSample(buffer, trackType);
  }

  /** Deck-Play/Pause. */
  public deckPlay(side: 'L' | 'R'): void {
    wakeAudio();
    // Lief der Titel schon über ▶ am Kanal, übernimmt ihn das Deck – nie zweimal gleichzeitig.
    const track = this.deckBindings[side]?.track;
    if (track && this.stripRuns.delete(track)) this.v2LiveSink.stopSample(track);
    this.deckPlayers[side].play();
  }

  public deckPause(side: 'L' | 'R'): void {
    this.deckPlayers[side].pause();
  }

  /** Deck-Stop zum CUE-Punkt (CDJ-Verhalten). */
  public deckStopToCue(side: 'L' | 'R'): void {
    this.deckPlayers[side].stopToCue();
  }

  /** Deck-Rate setzen (Tempo-Fader). */
  public deckSetRate(side: 'L' | 'R', rate: number): void {
    this.deckPlayers[side].setRate(rate);
  }

  /** Deck-Seek (Position in Sekunden). */
  public deckSeek(side: 'L' | 'R', position: number): void {
    this.deckPlayers[side].seek(position);
  }

  /** Deck-CUE (CDJ-Style: setzt CUE-Punkt oder springt dahin + pause). */
  public deckCue(side: 'L' | 'R'): void {
    this.deckPlayers[side].cue();
  }

  /** Deck-Hot-Cue (A–H: index 0–7). */
  public deckHotCue(side: 'L' | 'R', index: number, action: 'set' | 'jump' | 'delete'): void {
    this.deckPlayers[side].hotCue(index, action);
  }

  /** Deck-Loop In/Out. */
  public deckSetLoopIn(side: 'L' | 'R'): void {
    this.deckPlayers[side].setLoopIn();
  }

  public deckSetLoopOut(side: 'L' | 'R'): void {
    this.deckPlayers[side].setLoopOut();
  }

  public deckToggleLoop(side: 'L' | 'R'): void {
    this.deckPlayers[side].toggleLoop();
  }

  /** Deck-Beat-Jump. */
  public deckBeatJump(side: 'L' | 'R', beats: number, bpm: number): void {
    this.deckPlayers[side].beatJump(beats, bpm);
  }

  /** Deck-Slip-Mode. */
  public deckSetSlipMode(side: 'L' | 'R', enabled: boolean): void {
    this.deckPlayers[side].setSlipMode(enabled);
  }

  /** Deck-Key-Lock (Master Tempo). */
  public deckSetKeyLock(side: 'L' | 'R', enabled: boolean): void {
    this.deckPlayers[side].setKeyLock(enabled);
  }

  // ------------------------------------------------------------------ //
  //  Task 4: Monitor/Cue-Mix-Steuerung (1..4 Personen)                //
  // ------------------------------------------------------------------ //
  /** Gesamtpegel eines Monitors (0..1, 0 = stumm). */
  public setMonitorGain(mon: 'MON1'|'MON2'|'MON3'|'MON4', gain: number) {
    this.monitor.setMonitorGain(mon, gain);
  }

  /**
   * UI-2026-11-06-003: lokaler Kopfhörer-/Monitorpegel (0..1) für DIESES Gerät.
   * Anders als `setMonitorGain` (Cue-Bus eines Monitors) und `setMasterVolume`
   * (Master-Summe, wirkt auch auf Master-Stream und andere User) skaliert dieser
   * Pegel ausschließlich den eigenen MAIN-Abhörweg im V2-Monitor-Graph
   * (`mainMonitorGainNode`). Die Rampe ist die 10-ms-Glättung des
   * `AudioParameter` im V2-Graph – klickfrei, ohne hörbare Verzögerung.
   */
  public setLocalMonitorGain(gain: number): void {
    this.monitor.setLocalMonitorGain(gain);
  }

  /** Aktueller lokaler Kopfhörer-/Monitorpegel (0..1). */
  public getLocalMonitorGain(): number {
    return this.monitor.getLocalMonitorGain();
  }

  /** Setzt den individuellen Spur-Pegel (0..2) eines Tracks in einem Monitor-Cue. */
  public setMonitorTrackGain(mon: 'MON1'|'MON2'|'MON3'|'MON4', track: TrackType, gain: number) {
    this.monitor.setMonitorTrackGain(mon, track, gain);
  }

  /** Liest den Track-Pegel eines Monitors aus (für UI-Darstellung). */
  public getMonitorTrackGain(mon: 'MON1'|'MON2'|'MON3'|'MON4'): Record<TrackType, number> {
    return this.monitor.getMonitorTrackGain(mon);
  }

  /** Liefert die Monitor-Bus-Namen (gekürzt) als Konfig-Snapshot. */
  public getMonitorConfig() {
    return this.monitor.getMonitorConfig();
  }

  // ------------------------------------------------------------------ //
  //  Monitor-Quelle (pro User): MAIN | USER-MIX (MON1..MON4) | PLUGIN  //
  // ------------------------------------------------------------------ //

  /** Liefert die aktuell gewählte Monitor-Quelle des lokalen Users. */
  public getMonitorSource(): MonitorSource {
    return this.monitor.getMonitorSource();
  }

  /**
   * P0-6-Prüfpunkt: Abhör-Snapshot des lokalen Users.
   * Phase 9: Die hörbare Verdrahtung liegt im V2-Sink; `wired` zeigt, ob der
   * V2-Live-Sink verbunden ist.
   */
  public getMonitorRouting(): MonitorRoutingPlan & { wired: boolean; nodeGains: { main: number; cue: number } } {
    return this.monitor.getMonitorRouting();
  }

  /**
   * Wählt die Monitor-Quelle des lokalen Users:
   *  - 'MAIN'    -> fertige Master-Summe (Default)
   *  - 'MON'     -> eigener kompletter User-Mix (MON1..MON4, PDC-kompensiert)
   *  - 'PLUGIN'  -> Cue-Solo auf den Kanal des eigenen Plugins
   *
   * P0-6/D13: MAIN wird NIE vom Ausgang getrennt und der MAIN-Bus (inkl.
   * Master-Stream für die anderen User) bleibt unverändert – umgeschaltet
   * wird ausschließlich der lokale Abhörweg (Main-Monitor-Gain ↔ Cue-Gain).
   */
  public setMonitorSource(
    mode: MonitorSource,
    mon: MonitorUser = 'MON1',
    track?: TrackType | readonly TrackType[],
  ): void {
    this.monitor.setMonitorSource(mode, mon, track);
  }

  /** Separate one-way headphone Main; never fed into the shared master or capture buses. */
  public async setPrivateMainMonitorStream(stream: MediaStream | null): Promise<void> {
    const generation = ++this.privateMainGeneration;
    try { this.privateMainSource?.disconnect(); this.privateMainGain?.disconnect(); } catch { /* closed context */ }
    if (this.privateMainPlayback) { this.privateMainPlayback.pause(); this.privateMainPlayback.srcObject = null; }
    this.privateMainSource = null; this.privateMainGain = null; this.privateMainPlayback = null;
    this.monitor.setPrivateMainPresent(false);
    if (!stream || stream.getAudioTracks().length === 0) return;
    await this.init();
    if (generation !== this.privateMainGeneration) return;
    if (!this.ctx || typeof this.ctx.createMediaStreamSource !== 'function') return;
    const audioOnly = new MediaStream(stream.getAudioTracks());
    const source = this.ctx.createMediaStreamSource(audioOnly), gain = this.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain); gain.connect(this.ctx.destination);
    this.privateMainSource = source; this.privateMainGain = gain;
    // Chromium decodes remote RTP through a media sink; hardware output is muted here.
    if (typeof document !== 'undefined') {
      const playback = document.createElement('audio'); playback.muted = true; playback.srcObject = audioOnly;
      this.privateMainPlayback = playback; void playback.play().catch(() => {});
    }
    this.monitor.setPrivateMainPresent(true);
  }

  /**
   * DJ-PFL (mixerMONK): Kanal-Vorhearen pre-fader auf dem lokalen Cue-Bus.
   * `active = true` → Kanal solo aufs Vorhören; `false` → PFL für den Kanal
   * aus. Solange mindestens ein PFL aktiv ist, überschreibt das Vorhören den
   * lokalen Monitor-Weg (MAIN-Bus/Master-Stream bleiben unverändert).
   */
  public setChannelPfl(track: TrackType, active: boolean): void {
    this.monitor.setChannelPfl(track, active);
  }

  /** TODO G7: DJ-Cue getrennt auf Kopfhörerausgang (nur Mixer-Halter wirksam, nur Arbeitsspeicher). */
  public setCueDevice(cfg: { mix: number; gain: number } | null): void {
    this.monitor.setCueDevice(cfg);
  }

  /** Liefert die aktuell vorgehörten Kanäle (leer = kein PFL aktiv). */
  public getPflTracks(): TrackType[] {
    return this.monitor.getPflTracks();
  }

  /** MAIN-Berechtigung setzen (App ruft das je Lock-Status des mixerMONK-Halters). */
  public setMainHolderActive(active: boolean): void {
    // Wer den Mixer abgibt, kann seine Titel nicht mehr anhalten: sie enden hier, sonst liefen sie auf diesem Gerät weiter.
    if (!active && this.monitor.isMainHolderActive()) for (const track of this.titleTracks) this.haltTitle(track);
    this.monitor.setMainHolderActive(active);
  }
  public isMainHolderActive(): boolean { return this.monitor.isMainHolderActive(); }

  /** DJ gibt einen MAIN-Kanal frei (andere User dürfen hineinladen). */
  public setTrackReleased(track: TrackType, released: boolean): void {
    this.monitor.setTrackReleased(track, released);
  }
  public isTrackReleased(track: TrackType): boolean { return this.monitor.isTrackReleased(track); }

  /** DJ/released track, or this actor's active R10 source capability. No monitor routing changes. */
  public canLoadTrack(track: TrackType): boolean {
    return this.monitor.canLoadTrack(track) || this.backendMainSourceChannels.has(track);
  }

  /**
   * Berechnet den Abhörplan neu (reine Policy in `core/audio/monitorRouting`)
   * und überträgt ihn auf die Audio-Knoten. Die Umschaltung läuft als kurze
   * Rampe (10 ms) – klickfrei, aber ohne hörbare Verzögerung
   * („zurück auf MAIN → sofort Gesamtmix").
   */
  private applyMonitorPlan(): void {
    this.monitor.applyPlan();
  }

  /** P0-2: Synth-Graph (it-synth) erst bei erster Aktivierung aufbauen. */
  public ensureSynthGraph(): Promise<void> {
    if (!this.synthGraphPromise) {
      this.synthGraphPromise = (async () => {
        // RT-AUDIT-P0-006: itSynth processor is now integrated directly into V2SinkEngine
        // No separate worklet initialization needed
      })().catch((e) => {
        console.warn('[audio] Synth-Graph konnte nicht geladen werden:', (e as Error).message);
      });
    }
    return this.synthGraphPromise;
  }

  /**
   * Erstellt den sample-genauen Instrumenten-Synthesizer (`it-synth-processor`).
   * Erzeugt die Worklet-Node und verbindet sie auf den GLOBAL_MASTER-Bus. Die
   * tatsächliche Instrumenten-Instruktion (`config`) wird erst beim ersten
   * Note-On gesendet, so dass das Worklet ohne Initial-Instrukt aktive ist.
   */

  /** Wandelt eine instrumentMONK-Definition in ein worklet-taugliches PitchDef um. */
  private toPitchDef(def: InstrumentDefinition): Record<string, unknown> {
    return toPitchDefImpl(def) as unknown as Record<string, unknown>;
  }

  /** Steuert den Synth (Note-On) hörbar über den V2-Sink, auf dem Bus des syntisamplerMONK (oder dem gewählten Ziel). */
  public noteOnWorklet(freq: number, velocity = 1, _osc = 'saw', track: TrackType = SOURCE_CHANNEL.syntisampler) {
    if (this.titleTracks.has(track)) return;
    this.synthNoteTrack = track;
    this.captureLog.recordNoteFreq(this.ctx?.currentTime ?? 0, track, freq, velocity);
    this.instrumentNotes.noteOn(freq, velocity, track);
  }
  public noteOffWorklet() {
    // Monophoner Pfad ohne Notenidentität: löst alle gehaltenen Noten der Spur.
    this.captureLog.recordNoteOff(this.ctx?.currentTime ?? 0, this.synthNoteTrack, -1);
    this.instrumentNotes.noteOff(this.synthNoteTrack);
  }
  private synthNoteTrack: TrackType = SOURCE_CHANNEL.syntisampler;

  public async play() {
    // MAIN-Schutz: Transport startet nur beim mixerMONK-Halter.
    if (!this.monitor.isMainHolderActive()) return;
    wakeAudio();
    const request = ++this.playRequest;
    this.idleDetector.activity(); // AM-E6-5: Play beendet Idle-Suspend
    // Phase 9: V2-Transport läuft über den sample-genauen AudioWorklet-
    // Scheduler (v2SinkProcessor/V2SampleClock) – kein V1-Scheduler mehr.
    await this.ensureInitialized();
    const connected = await this.connectV2LiveOutput();
    // STOP (oder ein neueres PLAY) während des Aufbaus gewinnt.
    if (!connected || request !== this.playRequest) return;
    this.syncV2PatternsToLiveSink();
    this.syncV2SamplesToLiveSink();
    this.syncV2SynthSourcesToLiveSink();
    // IDEA-2026-10-07-A-F1: Raster-Anker kommt exakt aus dem Worklet
    // (`transport-started`); bis dahin kein Anker (keine currentTime-Näherung).
    this.captureTransportStartSec = null;
    this.captureTransportStartFrame = null;
    this.lastTransportStep = null;
    this.startV2Transport();
    this.isPlaying = true;
  }

  /** Startet den sample-genauen V2-Transport mit den aktuellen Parametern. */
  private startV2Transport(): void {
    this.v2LiveSink.startTransport({
      bpm: Tone.Transport.bpm.value,
      swing: this.swing,
      gate: this.gate,
      stepCount: this.stepCount,
    });
  }

  /** Laufende Nummer des letzten Wiedergabewunsches; STOP macht ausstehende PLAYs ungültig. */
  private playRequest = 0;

  public stop() {
    if (!this.monitor.isMainHolderActive()) return;
    this.playRequest += 1;
    this.stopSerial += 1;
    this.stripRuns.clear();
    this.isPlaying = false;
    // STOP hält alles an, was klingt: auch Decks und angespielte Titel/Samples.
    for (const side of ['L', 'R'] as const) if (this.deckPlayers[side].getState().playing) this.deckPlayers[side].pause();
    for (const track of V2_CHANNELS) this.v2LiveSink.stopSample(track);
    this.allNotesOffItSynth();
    this.stopPreview();
    // Ein ausdruecklicher Stop ist der Widerruf des Wiedergabewunsches: kommt
    // der Context danach aus einer Unterbrechung zurueck (`running`), darf der
    // Transport NICHT von selbst wieder anlaufen.
    this.wasPlayingBeforeSuspend = PLAY_INTENT_AFTER_USER_STOP;
    this.captureTransportStartSec = null;
    this.captureTransportStartFrame = null;
    this.lastTransportStep = null;
    // Der Sink bleibt verbunden: ein Abbau trennte bei jedem STOP die Quellen vom
    // Backend-Main („source sink was replaced"), und Vorhören/Deck blieben danach stumm.
    this.v2LiveSink.stopTransport();
    this.publishSharedClock(false, false);
  }

  public dispose() {
    this.setPrivateMainMonitorStream(null);
    this.stop();

    // Preview-Player entsorgen (Leak-Schutz).
    this.samplePreview.reset();

    // Decks trennen (ihre Stimme hängt am V2-Sink, der hier abgebaut wird).
    for (const side of ['L', 'R'] as const) {
      this.deckBindings[side] = null;
      this.deckPlayers[side].dispose();
    }

    // Sample-Player-Zustand zurücksetzen.
    this.samplePlayers = {};
    this.trackSampleUrl = {
      channel1: null, channel2: null, channel3: null, channel4: null,
      channel5: null, channel6: null, channel7: null, channel8: null,
    };

    // Kanalzug-Zustand zurücksetzen (keine Audio-Nodes mehr – reine Zustände).
    this.channelStrip.reset();

    // Spatial-Zustand zurücksetzen.
    this.spatial.reset();

    // Legacy-Taps zurücksetzen (V2-Ausgang wird über v2LiveSink abgegriffen).
    this.outputGain = null;
    this.masterStreamTap = null;
    this.mainMonitorGain = null;
    this.cueTrackGains = {};
    this.cueBus = null;
    this.cueOutGain = null;
    this.monitor.reset();

    // PDC-Delay abräumen.
    try { this.cuePdcDelay?.disconnect(); } catch { /* ignore */ }
    this.cuePdcDelay = null;

    // Drum-Buffer-Cache freigeben.
    this.drumBufferCache.clear();
    this.drumBufferPromises.clear();

    // Phase 9: Keine Mastering-No-Op-Kette mehr – nur Zustände zurücksetzen.
    this.masterVolume?.dispose();
    Object.values(this.masterBuses).forEach(b => b.dispose());

    // Worklets trennen und nullen (keine Zombie-Nodes nach dispose()+init()).
    for (const key of ['dspNode', 'eqNode', 'masteringNode',
      'itSynthNode', 'effectNode', 'dynamicsNode',
      'granularNode', 'fm6Node', 'drumSynthNode'] as const) {
      try {
        (this as unknown as Record<string, { disconnect: () => void } | null>)[key]?.disconnect();
      } catch { /* bereits getrennt */ }
    }
    this.dspNode = null as unknown as typeof this.dspNode;
    this.eqNode = null as unknown as typeof this.eqNode;
    this.masteringNode = null as unknown as typeof this.masteringNode;
    // RT-AUDIT-P0-005: keine Analyse-Knoten mehr (siehe init()).
    this.v2LiveSink.stopUnderrunWatch();
    this.stopRenderLoadProbe?.();
    this.stopRenderLoadProbe = null;
    this.effectNode = null;
    this.dynamicsNode = null;
    this.granularNode = null;
    this.fm6Node = null;
    this.drumSynthNode = null;

    // V2-Live-Sink trennen (falls verbunden).
    this.v2LiveSink.disconnect();
    this.captureTap.stop();

    this.initialized = false;
  }

  public getInstrumentPatches() {
    return instrumentPatches();
  }

  /**
   * MIDI-Ausdruck (Pitchbend/Modwheel/CC7×CC11) an die instrumentMONK-Pfade,
   * die ihn real umsetzen: itSynth im V2-Worklet (Rampen) und SFZ-Bank im
   * V2-Worklet (geglättete Abspielrate/Gain; kein Modwheel-Ziel). Die
   * additiven akustischen Instrumente 1..50 laufen ebenfalls im itSynth.
   */
  public instrumentExpression(expr: { pitchBendSemis: number; modWheel: number; gain: number }): void {
    this.v2LiveSink.itAutomate('pitchBend', expr.pitchBendSemis, 0.005);
    this.v2LiveSink.itAutomate('vibrato', expr.modWheel, 0.03);
    this.v2LiveSink.itAutomate('expression', expr.gain, 0.02);
    this.v2LiveSink.sfzControl(this.sfz.channel, expr.pitchBendSemis, expr.gain);
  }

  /** Capture-Log: Control Change des instrumentMONK (Spur wie dessen Noten). */
  public recordInstrumentCc(controller: number, value: number): void {
    this.captureLog.recordCc(this.ctx?.currentTime ?? 0, 'channel5', controller, value);
  }

  /** Capture-Log: Pitchbend des instrumentMONK (14 Bit). */
  public recordInstrumentPitchBend(value14: number): void {
    this.captureLog.recordPitchBend(this.ctx?.currentTime ?? 0, 'channel5', value14);
  }

  /**
   * Note-Off: `note` benennt die zu lösende Note (mehrstimmig), `time` den
   * Zeitpunkt am Instrument-Synth. Ohne `note` werden alle Stimmen frei.
   */
  public instrumentRelease(note?: string | number, time?: number, captureNote?: string | number) {
    // Capture-Log: Note-Off auf der Spur der Note-Ons (`playSynthesisInstrument`,
    // `instrumentNote`); ohne Note = alle gehaltenen Noten.
    const cn = captureNote ?? note;
    const midi = cn === undefined ? -1 : typeof cn === 'number' ? cn : freqToMidi(Tone.Frequency(cn).toFrequency());
    this.captureLog.recordNoteOff(this.ctx?.currentTime ?? 0, 'channel5', midi);
    void time;
    // itSynth-Stimmen kennen ihre (transponierte) Note – nur diese lösen;
    // ADSR-Release im Audio-Thread.
    this.v2LiveSink.itNoteOff(cn ?? undefined);
  }

  /** Harte Note-Aus (alle Stimmen) – für Umschalten/Stop. */
  public allNotesOffItSynth() {
    this.instrumentNotes.allNotesOff();
  }

  // --- Task 1/3: sample-genaue Automation + Stimmen-Status des it-synth ---
  /** Aktive Stimmen (zuletzt vom Worklet gemeldet). */
  public itSynthActiveVoices = 0;
  /** Callback für Stimmen-Status-Updates (UI-Spiegelung). */

  /** Sendet eine sample-genaue Automations-Rampe an den instrumentMONK-Worklet. */
  public automateItSynthParam(
    param: 'cutoff' | 'resonance' | 'modIndex' | 'gain' | 'lfoRate' | 'lfoDepth',
    value: number,
    rampTime = 0.02,
  ) {
    this.instrumentNotes.automate(param, value, rampTime);
  }

  /**
   * Erzeugt eine MediaStream-Destination am Master-Ausgang (für Stream/SFU).
   * Liefert null, wenn kein AudioContext/Master vorhanden ist (kein Fake).
   */
  public createMasterStreamDestination(): MediaStreamAudioDestinationNode | null {
    return this.masterTap.create();
  }

  /** Trennt eine zuvor erzeugte Master-Stream-Destination sauber. */
  public disconnectMasterStreamDestination(dest: MediaStreamAudioDestinationNode): void {
    this.masterTap.disconnect(dest);
  }

  /**
   * VisualMONK: Analyser-Tap am hörbaren V2-Ausgang (reiner Fan-out, verändert
   * den Signalweg nicht). Liefert `null`, wenn der V2-Sink nicht verbunden ist –
   * der Visualizer bleibt dann im Ruhezustand, statt Stille als Audio zu verkaufen.
   */
  public createVisualAnalyser(fftSize = 2048): AnalyserNode | null {
    return this.masterTap.createAnalyser(fftSize);
  }

  /** Trennt einen Visual-Analyser sauber vom V2-Ausgang. */
  public disconnectVisualAnalyser(analyser: AnalyserNode): void {
    this.masterTap.disconnectAnalyser(analyser);
  }

  /**
   * UI2-P1-002: Transport-Position in Sekunden ab Takt 1 (Anzeige im Mastergraph,
   * Phase für Deck-SYNC); gestoppt 0. Nicht `Tone.Transport.seconds`: diese Uhr
   * läuft seit dem Audiostart der App und kennt weder PLAY noch STOP.
   */
  public getTransportSeconds(): number {
    const pos = this.getTransportPosition();
    return pos ? sixteenthToSeconds(pos.sixteenth, pos.segments) : 0;
  }

  /** Audio-Health-Snapshot für den Echtzeit-Performance-Monitor. */
  public getAudioHealth(): { state: string; sampleRate: number; baseLatencyMs: number; outputLatencyMs: number } {
    const ctx = this.ctx as unknown as {
      state?: string; sampleRate?: number; baseLatency?: number; outputLatency?: number;
    } | null;
    return {
      state: ctx?.state ?? 'closed',
      sampleRate: ctx?.sampleRate ?? 0,
      baseLatencyMs: (ctx?.baseLatency ?? 0) * 1000,
      // Chromium liefert outputLatency (Ausgabe-Puffer); andere Browser 0.
      outputLatencyMs: (ctx?.outputLatency ?? 0) * 1000,
    };
  }

  /**
   * A-4: Latenz-Budget inkl. Mastering-Lookahead/PDC je Stufe.
   * RT-AUDIT-P0-004: `masteringLookaheadMs` ist die ECHTE Latenz des
   * MasteringNode im V2-Live-Pfad (lookaheadSamples / sampleRate, dieselbe
   * Funktion wie Node und PDC – z. B. 221/44100 = 5,011 ms). Der V2-Cue-Weg zum
   * Monitor ist um denselben Betrag kompensiert (V2MonitorGraph.cuePdc).
   */
  public getLatencyBudgetMs(): {
    masteringLookaheadMs: number;
    /** DSP-P1-OVS-001: Zusatzlatenz des oversampelten DSP-Saettigers (0 ohne Drive). */
    saturatorOversamplingMs: number;
    cuePdcMs: number;
    outputLatencyMs: number;
    totalMs: number;
  } {
    const health = this.getAudioHealth();
    const sr = health.sampleRate > 0 ? health.sampleRate : 48000;
    const masteringLookaheadMs = (masteringLookaheadSamples(sr) / sr) * 1000;
    const saturatorOversamplingMs = (this.v2LiveSink.masterDspLatencySamples / sr) * 1000;
    return {
      masteringLookaheadMs,
      saturatorOversamplingMs,
      // Die Cue-PDC gleicht Lookahead UND Saettiger-Latenz aus (V2MonitorGraph.cuePdc).
      cuePdcMs: masteringLookaheadMs + saturatorOversamplingMs,
      outputLatencyMs: health.outputLatencyMs,
      totalMs: health.baseLatencyMs + health.outputLatencyMs + masteringLookaheadMs + saturatorOversamplingMs,
    };
  }

  /**
   * RT-AUDIT-P1-012-F1: baut den AudioContext zur Laufzeit kontrolliert neu auf.
   * Bisher wirkten sampleRate/latencyHint nur im Konstruktor (beim ersten
   * Audio-Start); eine spätere Wahl im Einstellungsdialog griff nie.
   *
   * Ablauf: Graphzustand sichern → Transport stoppen → dispose() (Node-Zustand
   * abräumen) → `replaceAudioContext(options)` (alter Context wird geschlossen,
   * Subscriber per `onContextReplaced` benachrichtigt) → init() (Worklets für den
   * neuen Context laden, V2-Sink verbinden) → Zustand wieder anwenden und in den
   * V2-Graph spiegeln.
   *
   * Hinweis: Die Neu-Bindung der Context-Halter (Master-Stream/Medien, Mikrofon,
   * Recorder, Spatial, Provider) läuft über `onContextReplaced` – soweit in
   * diesem Build verfügbar.
   */
  public async restartAudioContext(options?: AudioContextOptions): Promise<boolean> {
    const state = this.exportGraphState();
    this.dispose(); // stoppt den Transport, raeumt Node-/Kanalzustand ab
    const ctx = Tone.replaceAudioContext(options);
    if (!ctx) return false;
    await this.init();
    try { this.importGraphStateV2(state); } catch { /* Zustand ist best effort */ }
    this.syncV2FromV1();
    this.syncV2PatternsToLiveSink();
    this.syncV2SamplesToLiveSink();
    return true;
  }

  /** App-weites Ausgabegerät setzen (setSinkId, z. B. ASUS Xonar U7). */
  public async setOutputDevice(deviceId: string): Promise<void> {
    if (!this.ctx) return;
    const ctx = this.ctx as unknown as { setSinkId?: (id: string) => Promise<void> };
    if (typeof ctx.setSinkId === 'function' && deviceId) {
      try {
        await ctx.setSinkId(deviceId);
        this.lastDeviceError = null;
      } catch (e) {
        // USB-Interface getrennt / Device nicht mehr vorhanden: App darf nicht
        // crashen; Fehler für die UI merken, Default-Device bleibt aktiv.
        this.lastDeviceError = (e as Error).message;
        console.warn('[audio] setSinkId fehlgeschlagen (Device-Loss?):', this.lastDeviceError);
      }
    }
  }

  // --- Task 2.1.4 / F4: JSON-serialisierbarer Audio-Graph (Export/Import) ---
  private graphStateBridge = new GraphStateBridge();

  /** V2-Playback-Engine (voller Ersatzpfad für den V1-Transport).
    *  Phase 9: Der Startmodus ist immer 'v2' – es gibt keinen V1-Fallback mehr. */
    public playbackMode: AudioPlaybackMode = initialPlaybackMode();
    public graphPlayback = new GraphPlaybackEngine((source, _ctx) =>
      this.buildWorkletChain(['eq3', 'mastering'], source).output,
    );

  public setPlaybackMode(mode: AudioPlaybackMode): void {
    const resolved = resolvePlaybackMode(mode);
    if (resolved === this.playbackMode) return;
    this.playbackMode = resolved;
    if (resolved === 'v2') this.stop();
  }

  // NEW-D4-1: V2-StudioGraph (backend-unabhängiger Mischpfad) für Offline-/Tests.
  // Live-Output läuft über v2LiveSink (V2SinkEngine im AudioWorklet, Phase 1).
  public v2Studio = new V2StudioGraph();

  /** V2-Live-Output-Sink: rendert V2StudioGraph im AudioWorklet zur Destination. */
  public v2LiveSink = new V2LiveSink({
    onFault: (info) => { this.v2SinkRecovery.handleFault(info); },
    // IDEA-2026-10-07-A-F1: exakter Transport-Start für das Capture-Raster.
    onTransportStarted: (frame, timeSec) => { this.onV2TransportStarted(frame, timeSec); },
    // AUDIO-2026-11-06-002: Step-Impulse (Lampen + dropMONK-Clock).
    onStep: (info) => { this.onV2Step(info); },
    // TODO K1: Watchdog-Bypass einer Quelle an Abonnenten (App → Session-Meldung).
    onWatchdogTrip: (info) => { this.v2WatchdogListeners.forEach((l) => { try { l(info); } catch { /* ignore */ } }); },
  });

  private readonly v2WatchdogListeners = new Set<(info: { channel: string; reason: WatchdogReason }) => void>();

  /** TODO K1: Watchdog-Auslösungen des V2-Live-Sinks abonnieren. */
  public onV2WatchdogTrip(cb: (info: { channel: string; reason: WatchdogReason }) => void): () => void {
    this.v2WatchdogListeners.add(cb);
    return () => { this.v2WatchdogListeners.delete(cb); };
  }

  /** TODO K1: Watchdog-Bypass eines Kanals aufheben (explizite Nutzeraktion). */
  public resetV2Watchdog(channel: string): boolean {
    return this.v2LiveSink.resetWatchdog(channel);
  }

  /**
   * RT-AUDIT-P0-007: Fehlerpfad des V2-Live-Sinks. `processorerror` (Prozessor
   * tot) bzw. dauerhafte `render-error` (≥ 50 in 2 s) → Neuaufbau mit
   * vollständigem Zustandsabgleich; höchstens 3 Neuaufbauten pro 60 s, danach
   * Fehlerzustand (UI: „Audio-Engine gestört – bitte neu laden“).
   */
  private readonly v2SinkRecovery = new SinkRecoveryController({ rebuild: () => this.rebuildV2LiveSink() });

  /** RT-AUDIT-P0-007: Anzeige-Zustand des Fehlerpfads (EngineStatusBadge). */
  public getV2SinkRecoveryStatus(): SinkRecoveryStatus {
    return this.v2SinkRecovery.status();
  }

  /**
   * RT-AUDIT-P0-007: V2-Live-Sink neu aufbauen (neuer Prozessor) und den
   * kompletten Zustand abgleichen: Mix/Master/Monitor (`syncV2FromV1` in
   * `connectV2LiveOutput`), Master-Stream-/Capture-Abgriff, Patterns, Samples,
   * Synth-Quellen; ein laufender Transport startet wieder.
   */
  private async rebuildV2LiveSink(): Promise<boolean> {
    const wasPlaying = this.isPlaying;
    this.v2LiveSink.disconnect();
    const ok = await this.connectV2LiveOutput();
    if (!ok) return false;
    this.syncV2PatternsToLiveSink();
    this.syncV2SamplesToLiveSink();
    this.syncV2SynthSourcesToLiveSink();
    if (wasPlaying) {
      if (this.isPlaying) {
        // Der neue Prozessor startet den Transport bei Step 0 – Capture-Raster
        // wird mit seinem `transport-started`-Frame neu verankert.
        this.captureTransportStartSec = null;
        this.captureTransportStartFrame = null;
        this.lastTransportStep = null;
        this.startV2Transport();
      } else {
        // Während des Neuaufbaus gestoppt: Zustand wie nach stop() herstellen.
        this.v2LiveSink.disconnect();
      }
    }
    return true;
  }

  /** Verbindet den V2-Live-Output-Sink mit der AudioContext-Destination. */
  public async connectV2LiveOutput(): Promise<boolean> {
    await this.ensureInitialized();
    // Phase 4: V2-Sink folgt dem 2.1-/Stereo-Ausgabemodus des Master-Pfads.
    this.v2LiveSink.setOutputLayout(this.stereoMode === '2.1' ? '2.1' : 'stereo');
    const ok = await this.v2LiveSink.connect(this.ctx);
    if (ok) {
      this.syncV2FromV1();
      // AUDIO-P0-002: Master-Stream-Destination an den V2-Ausgang hängen.
      this.masterTap.reattach();
      // IDEA-2026-10-07-A: Capture-Abgriff (paralleler Fan-out) starten bzw. nachhängen.
      void this.captureTap.attach();
    }
    return ok;
  }

  /** @deprecated Legacy: Connect live worklet chain. Now handled by connectV2LiveOutput. Kept for backward compatibility with tests. */
  public connectLiveWorkletChain(): boolean {
    return false;
  }

  /** Capture möglich (SharedArrayBuffer + Cross-Origin-Isolation)? */
  public isCaptureSupported(): boolean {
    return this.captureTap.supported;
  }

  /** TODO J3: Capture-Ring lesen (letzte `seconds`), null ohne Abgriff. */
  /** TODO J5: kanalgetrennten Stem-Abgriff der acht V2-Quellen scharfschalten. */
  public armStemCapture(seconds: number): boolean {
    return this.v2LiveSink.armStemCapture(seconds) !== null;
  }

  /**
   * TODO J5/J3: aufgezeichnete Eingaben (Noten/Pads + Note-Off/CC/Pitchbend) und
   * gespielte Sequencer-Steps im Zeitfenster [from, to] (AudioContext-Sekunden) –
   * nur für den SMF-Export. `stems`: Steps in der Zeit der Stems statt am hörbaren Main.
   */
  public captureEventsBetween(fromSec: number, toSec: number, stems = false): CaptureMidiEvent[] {
    return this.captureLog.midiEventsBetween(fromSec, toSec, stems);
  }

  /** TODO J5: Stem-Abgriff beenden; ausgerichtete Kanäle + Abtastrate (oder null). */
  public stopStemCapture(): (StemCaptureData & { sampleRate: number }) | null {
    const sampleRate = this.ctx?.sampleRate ?? 0;
    const data = this.v2LiveSink.stopStemCapture();
    return data && sampleRate > 0 ? { ...data, sampleRate } : null;
  }

  public readCaptureAudio(seconds: number): { channels: [Float32Array, Float32Array]; sampleRate: number; endFrame: number | null } | null {
    const h = this.captureTap.current;
    if (!h) return null;
    // J3: über den Zähler lesen → Ende des Takes als exakter Kontext-Frame (MIDI-Fenster).
    const r = h.readSince(h.totalFrames() - Math.max(0, Math.floor(seconds * h.sampleRate)));
    const offset = h.contextOffset();
    return { channels: [r.left, r.right], sampleRate: h.sampleRate, endFrame: offset === null ? null : offset + r.toTotal };
  }

  /**
   * I2/J2: frame-gestempelte Quelle für recordMONK-Takes (Capture-Tap am
   * hörbaren V2-Ausgang); null ohne Tap (kein SAB) – dann MediaRecorder.
   */
  public frameTakeSource(): FrameTakeSource | null {
    const h = this.captureTap.current;
    return h && h.attached ? h : null;
  }

  /**
   * IDEA-2026-10-07-A: letzte 60 s Main-Audio + Pattern-Vorschlag aus den letzten 16 Takten.
   * TODO 2.6 I3: `timeSignature` = Projekt-Taktart vom Aufrufer (fehlt → 4/4).
   */
  public async captureNow(timeSignature?: unknown): Promise<CaptureResult> {
    return buildCaptureResult({
      log: this.captureLog,
      handle: this.captureTap.current,
      supported: this.captureTap.supported,
      nowSec: this.ctx?.currentTime ?? 0,
      bpm: Tone.Transport.bpm.value,
      transportStartSec: this.captureTransportStartSec,
      timeSignature,
      tempoMap: projectClockMeter()?.tempoMap ?? null,
    });
  }

  /** IDEA-2026-10-07-A-F1: Kopie der Engine-Kanal-Patterns (Anzeige). */
  public getSequencerPatterns(): Record<TrackType, boolean[]> {
    const all = this.sequencer.allPatterns();
    const out = {} as Record<TrackType, boolean[]>;
    for (const t of Object.keys(all) as TrackType[]) out[t] = [...all[t]];
    return out;
  }

  /** IDEA-2026-10-07-A-F1: Pattern-Änderungen abonnieren (Anzeige); liefert Abmeldung. */
  public addPatternListener(cb: () => void): () => void {
    return this.sequencer.addPatternListener(cb);
  }

  /** Ergänzt das Sequencer-Pattern (ODER) um einen Capture-Takt (Step 1–16). */
  public mergeCapturedBar(bar: CaptureBar): void {
    const merged = mergeCaptureBar(this.sequencer.allPatterns(), bar);
    for (const track of Object.keys(merged) as TrackType[]) this.sequencer.setPattern(track, merged[track]);
    // IDEA-2026-10-07-A-F2: die übernommenen Kanal-Steps werden Session-State -
    // der Server spiegelt den Stand, die anderen Geräte übernehmen ihn in ihre
    // Engine (und Main spielt ihn auch, wenn der Sequencer-Halter nicht
    // mixerMONK hält).
    this.publishSessionPatterns();
  }

  /** Startet einen hörbaren V2-Testton (Phase-1-Nachweis). */
  public async playV2TestTone(freq = 440, amplitude = 0.2): Promise<boolean> {
    await this.ensureInitialized();
    if (!(await this.connectV2LiveOutput())) return false;
    this.v2LiveSink.setMasterGain(1);
    return this.v2LiveSink.startTestTone(freq, amplitude);
  }

  /** Testton auf dem gewählten Ausgabegerät, vorbei an Pult und Main; liefert die Stopp-Funktion. */
  public async startDeviceTestTone(): Promise<(() => void) | null> {
    await this.ensureInitialized();
    return this.ctx ? startDeviceTestTone(this.ctx as AudioContext) : null;
  }

  /** Stoppt den V2-Testton und trennt den Live-Sink (kein Leerlauf im Audio-Thread). */
  public stopV2TestTone(): void {
    this.v2LiveSink.stopTestTone();
    this.v2LiveSink.disconnect();
  }

  /** Rendert einen V2-Block (128 Samples Stereo) durch den Graph. */
  public renderV2Block(): Float32Array[] | null {
    try {
      const sr = this.ctx?.sampleRate ?? 48000;
      return this.v2Studio.render({ sampleRate: sr, bufferSize: 128, quantum: 128 / sr, currentTime: Tone.now() });
    } catch {
      return null;
    }
  }

  /** V1-Zustand in den V2-Graph spiegeln (AUDIO-P1-002: Logik in src/audio/v2SyncMirror.ts). */
  public syncV2FromV1(): void {
    const channels: Record<string, { gainDb: number; pan: number; muted: boolean }> = {};
    for (const t of V2_CHANNELS) {
      channels[t] = {
        gainDb: this.channelStrip.gainNode(t)?.volume.value ?? 0,
        pan: this.channelStrip.panNode(t)?.pan.value ?? 0,
        muted: this.sequencer.isMuted(t),
      };
    }
    syncV2Mix(this.v2Studio, this.v2LiveSink, {
      channels,
      masterGainLinear: Math.pow(10, (this.masterVolume?.volume.value ?? -6) / 20),
      monitorPlan: this.monitor.getPlan(),
    });
  }

  /** Spiegelt alle Step-Patterns in den V2-Live-Sink (Phase 2). */
  public syncV2PatternsToLiveSink(): void {
    syncV2Patterns(this.v2LiveSink, this.sequencer.allPatterns());
  }

  /**
   * Spiegelt geladene Tone.js-/Browser-Player-Samples in den V2-Sink (Phase 3).
   * RT-AUDIT-P1-010: sendet nur, was der aktuelle Prozessor noch nicht hat
   * (z. B. nach Neuaufbau); bei `play()` mit unveränderten Samples: nichts.
   */
  public syncV2SamplesToLiveSink(): void {
    (['channel1','channel2','channel3','channel4','channel5','channel6','channel7','channel8'] as TrackType[]).forEach((t) => {
      const player = this.samplePlayers[t];
      const audioBuffer = player?.buffer?.get?.();
      if (audioBuffer) this.bridgeAudioBufferToV2(t, audioBuffer);
    });
  }

  /**
   * AUDIO-P0-001: Rollenbasierte Synth-Stimmen (kick/hat/clap/bass/lead) an den
   * V2-Sink übertragen, damit Pattern-Steps ohne Sample die richtige Stimme spielen.
   */
  public syncV2SynthSourcesToLiveSink(): void {
    syncV2Voices(this.v2LiveSink);
  }

  /**
   * RT-AUDIT-P1-010: Sample-Pool-Anbindung. Lädt jedes Sample einmal pro
   * Prozessor (copyFromChannel + Transfer) und ordnet es danach nur noch zu.
   * RT-AUDIT-P1-009: `prepare` resampelt jedes Sample VOR dem Laden auf die
   * Context-Rate (portabler Sinc-Resampler). Danach ist sourceRate ==
   * ctx.sampleRate und der Normalfall im Sink läuft ohne Interpolation.
   */
  private readonly v2Samples = new V2SampleUploader({
    getSink: () => this.v2LiveSink,
    prepare: (sample) => {
      const target = this.ctx?.sampleRate ?? 48000;
      if (!Number.isFinite(target) || sample.sourceRate === target) return sample;
      const r = resampleSincToRate(sample.left, sample.right, sample.sourceRate, target);
      return { left: r.left, right: r.right, sourceRate: r.sourceRate };
    },
  });

  /**
   * Bridge: decodierter AudioBuffer (Tone.js/Browser) → V2-Sample-Source.
   * RT-AUDIT-P1-010: unverändertes Sample (gleicher AudioBuffer, Prozessor kennt
   * es) → keine Port-Nachricht; der AudioBuffer bleibt unangetastet (es werden
   * Kopien übertragen, nie `getChannelData`-Ansichten).
   */
  public bridgeAudioBufferToV2(track: TrackType, audioBuffer: AudioBuffer): boolean {
    const ok = this.v2Samples.bridgeAudioBuffer(track, audioBuffer);
    // AUDIO-P0-BEATMATCH-B1: beim Import das Beat-Grid im Worker analysieren
    // (offline, nie im Audio-Thread). Fire-and-forget – die Wiedergabe wartet nicht.
    // Das Raster gehört zum Titel, nicht zum Bus: ein neuer Titel auf demselben Bus
    // bekommt ein eigenes, ein umgezogener behält seines.
    if (ok && (this.isMusicTrack(track) || this.titleTracks.has(track)) && this.beatGridBuffer.get(track) !== audioBuffer) {
      this.beatGridBuffer.set(track, audioBuffer);
      this.beatGrids.delete(track);
      let grid = this.gridCache.get(audioBuffer);
      if (!grid) {
        grid = beatWorkerBridge.analyzeBuffer(audioBuffer.getChannelData(0), audioBuffer.sampleRate);
        this.gridCache.set(audioBuffer, grid);
        grid.catch(() => this.gridCache.delete(audioBuffer));
      }
      void grid.then((g) => { if (this.beatGridBuffer.get(track) === audioBuffer) this.beatGrids.set(track, g); }).catch((e) => console.warn('[beatgrid] Analyse fehlgeschlagen:', e));
    }
    return ok;
  }

  /** AUDIO-P0-BEATMATCH-B1: nur Musik-/Stem-Tracks bekommen ein Beat-Grid. */
  private isMusicTrack(track: TrackType): boolean {
    // Rollen (UI2-P0-001): channel2 = song, channel8 = stem.
    return track === 'channel2' || track === 'channel8';
  }

  /**
   * Bridge: bereits dekodierte planare Samples (z. B. SFZ-/OPFS-Cache) → V2.
   * RT-AUDIT-P1-010: zwischengespeichert über die Identität von `left`; der
   * Aufrufer behält seine Arrays.
   */
  public bridgeDecodedSamplesToV2(
    track: TrackType,
    left: Float32Array,
    right?: Float32Array | null,
    sourceRate = 48000,
  ): boolean {
    return this.v2Samples.bridgeDecoded(track, left, right ?? null, sourceRate);
  }

  /**
   * AUDIO-P0-BEATMATCH-B1: Beat-Grid je Track. Die Analyse läuft offline im
   * `BeatDetectionWorker` (nie im Audio-Thread) und wird je Track gecacht.
   * Wird beim Import eines Sample-Buffers automatisch angestoßen.
   */
  private readonly beatGrids = new Map<TrackType, BeatGridInfo>();
  private readonly beatGridBuffer = new Map<TrackType, AudioBuffer>();
  private readonly gridCache = new WeakMap<AudioBuffer, Promise<BeatGridInfo>>();

  /** Startet die Beat-Analyse für einen Track (fire-and-forget, gecacht). */
  public analyzeBeatGrid(track: TrackType, left: Float32Array, sampleRate: number): Promise<BeatGridInfo> {
    return beatWorkerBridge.analyzeBuffer(left, sampleRate).then((grid) => {
      this.beatGrids.set(track, grid);
      return grid;
    });
  }

  /** Zuletzt ermitteltes Beat-Grid eines Tracks (oder null). */
  public getBeatGrid(track: TrackType): BeatGridInfo | null {
    return this.beatGrids.get(track) ?? null;
  }

  /**
   * Exportiert den kompletten hörbaren Zustand als JSON-fähiges Objekt.
   * AUDIO-P1-002: Feldauswahl und Fallbacks liegen in `audio/graphStateIO`;
   * hier steht nur der Adapter auf den Engine-Zustand.
   */
  public exportGraphState(): AudioGraphState {
    return readGraphState(this.graphStateSource);
  }

  /** Exportiert über die backend-unabhängige GraphStateBridge (Phase-1-Migration). */
  public exportGraphStateV2(): AudioGraphState {
    const state = this.exportGraphState();
    this.graphStateBridge.importState(state);
    return this.graphStateBridge.exportState(state);
  }

  /** Importiert über die GraphStateBridge und wendet den Zustand danach normal an. */
  public importGraphStateV2(state: AudioGraphState): boolean {
    if (!isAudioGraphState(state)) return false;
    this.graphStateBridge.importState(state);
    return true;
  }

  /** @deprecated Use importGraphStateV2 instead. Kept for backward compatibility with tests. */
  public importGraphState(state: AudioGraphState): boolean {
    return this.importGraphStateV2(state);
  }

  /**
   * Phase 6: Exportiert den vollständigen V2-Session-State
   * (AudioGraph + MonitorRouting + aktive Plugins + Transport-Metadaten).
   */
  public exportV2SessionState(sessionId = 'main-studio', actorId = 'localUser'): V2SessionGraphState {
    return exportV2SessionState({
      sessionId,
      graph: this.exportGraphState(),
      monitor: this.monitor.getPlan(),
      activePlugins: [...this.activePluginIds],
      updatedBy: actorId,
    });
  }

  /**
   * Phase 6: Importiert einen V2-Session-State und wendet Graph/Monitor/Plugins
   * auf die Engine an. Defensiv: ungültige Zustände werden abgelehnt.
   */
  public importV2SessionState(raw: unknown): boolean {
    const parsed = parseV2SessionState(raw);
    if (!parsed.ok) return false;
    const { graph, monitor, activePlugins } = parsed.state;

    if (!this.importGraphStateV2(graph)) return false;

    // Monitor-/Cue-Plan übernehmen (Cue-Matrix des Ziel-Monitors ersetzen).
    this.monitor.importRoutingPlan(monitor);

    // Audio-einspeisende Plugins des Session-Stands aktivieren (idempotent).
    for (const pluginId of activePlugins) {
      if (!this.activePluginIds.has(pluginId)) {
        try {
          this.activatePlugin(pluginId, 'PRO');
        } catch {
          /* Plugin-Aktivierung optional – Graph-Zustand zählt zuerst */
        }
      }
    }
    return true;
  }

  /** Registriert einen Worklet-Prozessor für den graphbasierten Migrationspfad. */
  public registerWorkletProcessor(spec: WorkletSpec): void {
    workletGraphRuntime.registerWorklet(spec);
  }

  /** Baut Source → Worklet-Kette als kompilierten ProcessingPlan. */
  public buildWorkletChain(workletIds: string[], source: Float32Array[]): WorkletChainResult {
    const len = source[0]?.length ?? 128;
    const sampleRate = this.ctx?.sampleRate ?? 48000;
    const ctx = { sampleRate, bufferSize: len, currentTime: 0, quantum: len / sampleRate };
    return workletGraphRuntime.buildChain(workletIds, source, ctx);
  }

  /**
   * Deterministischer Offline-Bounce über dieselbe Worklet-Kette (V2-Pfad).
   * `tailSeconds` hängt Stille-Blöcke an, damit Delay-/Reverb-Tails ausklingen.
   */
  public bounceGraph(source: Float32Array[], workletIds: string[], opts?: { tailSeconds?: number }): BounceResult {
    if (workletGraphRuntime.listWorklets().length === 0) {
      registerReferenceWorkletSpecs(workletGraphRuntime);
    }
    const engine = new OfflineBounceEngine(this.ctx?.sampleRate ?? 48000);
    return engine.bounce(source, workletIds, { tailSeconds: opts?.tailSeconds ?? 2 });
  }

  /** Phase 5: Offline-Bounce durch echte V2-Processing-Nodes (EQ/DSP/FX/Dynamics/Mastering). */
  public bounceV2NodeChain(source: Float32Array[], nodes: IAudioNode[], opts?: { tailSeconds?: number }): BounceResult {
    const engine = new OfflineBounceEngine(this.ctx?.sampleRate ?? 48000);
    return engine.bounceNodeChain(source, nodes, { tailSeconds: opts?.tailSeconds ?? 2 });
  }

  /** Listet alle registrierten Worklet-Prozessoren. */
  public listWorkletProcessors(): string[] {
    return workletGraphRuntime.listWorklets();
  }

  // --- Phase-1-Migration: V2-Transport über den AudioGraph (Worklet-Kette) ---
  // Die echten WebAudio-/Tone-Pfade (V1) bleiben für die UI unverändert; V2
  // verarbeitet ausschließlich über den backend-unabhängigen ProcessingPlan.

  public graphTransportState = { playing: false };
  public lastGraphOutput: Float32Array[] | null = null;

  // Phase 3: Source → Extraction → AudioObject Pipeline.
  public spatialSceneV2 = new SpatialScene();
  public sourceExtraction = new SourceExtractionPipeline(this.spatialSceneV2);

  /** Nimmt Audio-Quellen entgegen und legt sie als AudioObjects in der SpatialScene ab. */
  public ingestAudioSources(sources: AudioSourceInput[]) {
    return this.sourceExtraction.process(sources);
  }

  public async playV2(): Promise<void> {
    this.graphTransportState.playing = true;
  }

  public stopV2(): void {
    this.graphTransportState.playing = false;
  }

  /** Triggert einen Impuls über die Worklet-Kette und liefert den Graph-Output. */
  public triggerEventV2(_track: TrackType, velocity = 1.0): Float32Array[] | null {
    const len = 128;
    const sr = this.ctx?.sampleRate ?? 48000;
    const source: Float32Array[] = [new Float32Array(len)];
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      source[0][i] = Math.sin(2 * Math.PI * 440 * t) * velocity * Math.exp(-t * 8);
    }
    const chain = this.buildWorkletChain(['eq3', 'mastering'], source);
    this.lastGraphOutput = chain.output;
    this.graphTransportState.playing = true;
    return chain.output;
  }

  /**
   * Spielt ein Synthese-Instrument aus dem erweiterten Katalog (`instrumentMONK`):
   * Analog-Synth (subtraktiv), FM, Drum/Perc, FX. Nutzt dieselbe Dispose-Gruppe
   * wie die akustischen Patches, läuft aber über eigene Tone-JS-Ketten.
   * Auch die additiven akustischen Patches 1..50 laufen hier (itSynth-Stimme).
   * RT-AUDIT-P0-006: Jetzt über V2SinkEngine.itSynth (sample-genauer AudioWorklet-Ersatz).
   */
  public playSynthesisInstrument(def: InstrumentDefinition, note: string | number, velocity = 1) { // NOSONAR: bewusst komplexe Audio-/DSP-/UI-Logik; Refactoring wuerde Risiko erhoehen
    // Auf dem Instrumenten-Bus liegt ein Bibliothekstitel (Pult-Eingangswahl).
    if (this.titleTracks.has('channel5')) return;
    this.ensureInitialized();

    // Der hörbare Weg ist EINER: itSynth im Worklet, gerendert auf den
    // Instrument-Vertragskanal. Der frühere Zusatz `synthTrigger` startete
    // parallel die generische Sequencer-Stimme (Drums auf channel2) – jede Note
    // klang doppelt und hing am falschen Kanalzug. Nur die Capture-Spur bleibt.
    const v2Freq = typeof note === 'number'
      ? Tone.Frequency(note, 'midi').toFrequency()
      : Tone.Frequency(note).toFrequency();
    this.captureLog.recordNoteFreq(this.ctx?.currentTime ?? 0, 'channel5', v2Freq, velocity);

    // RT-AUDIT-P0-006: itSynth instrument over V2SinkEngine (sample-accurate replacement for it-synth-processor)
    const pitchDef = this.toPitchDef(def) as unknown as InstrumentPitchDef;
    const configured = this.v2LiveSink.itConfig(pitchDef);
    const delivered = this.v2LiveSink.itNoteOn(note, velocity);
    if (!configured || !delivered) {
      // Kein stiller Verlust: die Note bleibt im Sink vorgemerkt und wird beim
      // nächsten Connect/Neuaufbau nachgeliefert; hier bleibt es sichtbar.
      console.warn(
        `[audio] Instrument-Note ${String(note)} nicht live zugestellt (Sink offline) – `
        + 'wird beim nächsten Connect nachgeliefert.',
      );
    }
  }
  private previewSerial = 0;
  /** Stoppt die laufende Hörprobe (falls aktiv) und gibt den Player frei. */
  public stopPreview(): void {
    this.previewSerial += 1;
    this.samplePreview.stopPreview();
    const track = this.previewTrack;
    this.previewTrack = null;
    if (!track) return;
    this.v2LiveSink.stopSample(track);
    // Die Hörprobe darf nicht auf dem Bus liegen bleiben (Steps/▶ der Quelle spielten sie sonst).
    const own = this.samplePlayers[track]?.buffer?.get?.();
    if (own && own.numberOfChannels > 0) this.bridgeAudioBufferToV2(track, own);
    else this.v2LiveSink.clearChannelSample(track);
    if (this.monitor.isMainHolderActive() && !this.deskTracks.has(track)) this.setChannelGain(track, 0);
  }

  /** Läuft (oder lädt) gerade die Hörprobe dieser URL? */
  public isPreviewing(url: string): boolean { return this.samplePreview.isPreviewing(url); }

  /** Bus der laufenden Hörprobe (liegt auf keinem Pultkanal, nur auf diesem Gerät hörbar). */
  public getPreviewTrack(): TrackType | null { return this.previewTrack; }

  /**
   * Hörprobe. Mit `url` auf einem Bus, der auf keinem Pultkanal liegt – die laufende
   * Mischung bleibt unberührt; sind alle belegt, auf `track`. Bis 2026-12-22 war dieser
   * Weg eine leere Hülle (nur Log): LOAD/Vorhören blieb stumm.
   */
  public previewSample(track: TrackType, time?: number, url?: string): void {
    this.stopPreview();
    let target = track;
    if (url) {
      const free = this.freePreviewTrack();
      if (free) { target = free; this.previewTrack = free; }
      else if (this.titleTracks.has(track)) return;
    }
    const run = url ? ++this.previewSerial : 0, stops = this.stopSerial;
    void this.connectV2LiveOutput().then((ok) => {
      // STOP oder eine neuere Hörprobe während des Aufbaus gewinnt.
      if (!ok || (url ? run !== this.previewSerial : stops !== this.stopSerial)) return;
      if (this.previewTrack === target) this.setChannelGain(target, 0.8);
      this.samplePreview.previewSample(target, time, url);
    });
  }

  /** Bus für eine Hörprobe, der den Hauptmix nicht berührt. */
  private freePreviewTrack(): TrackType | undefined {
    // Ohne Mixer mischt dieses Gerät kein Pult: tabu sind nur Busse, die es selbst in den Hauptmix liefert.
    const holder = this.monitor.isMainHolderActive();
    return PREVIEW_TRACKS.find((t) => (holder ? !this.deskTracks.has(t) && !this.titleTracks.has(t) : !this.backendMainSourceChannels.has(t)));
  }

  /** URL der aktuell laufenden Hörprobe (null = keine aktiv). */
  public getPreviewUrl(): string | null {
    return this.samplePreview.getPreviewUrl();
  }

  /**
   * Spielt einen synthetischen Klang (Vorhör-Tasten, Instrument-Spielfläche, Presets).
   * Mit `track` als Klang dieses Quell-Plugins auf dessen Bus; ohne `track` als private
   * Hörprobe auf einem Bus, der auf keinem Pultkanal liegt (wie `previewSample`).
   * Der frühere Tone-Synth hing an einem Kanalknoten ohne Verbindung zum Ausgang: stumm.
   */
  public previewSynthesizedSample(params: RenderParams, track?: TrackType): void {
    this.ensureInitialized();
    const id = `tone:${params.oscillatorType ?? ''}:${params.frequency ?? ''}:${params.decay ?? ''}`;
    const data = () => renderPresetSamples(params);
    if (track) {
      void this.playSourceOneShot(track, id, data, RENDER_SAMPLE_RATE, SYNTH_PREVIEW_GAIN);
      return;
    }
    this.stopPreview();
    const free = this.freePreviewTrack();
    if (!free) return;
    this.previewTrack = free;
    const run = ++this.previewSerial;
    void this.connectV2LiveOutput().then((ok) => {
      if (!ok || run !== this.previewSerial || this.previewTrack !== free) return;
      this.setChannelGain(free, 0.8);
      this.v2LiveSink.playOneShot(free, id, data, RENDER_SAMPLE_RATE, SYNTH_PREVIEW_GAIN);
    });
  }

  /** Fertig gerechneter Ton als private Hörprobe (Drop-Vorschläge); wie `previewSample`, nur auf diesem Gerät. */
  public previewPcm(left: Float32Array, right: Float32Array | null, sampleRate: number): boolean {
    this.stopPreview();
    const free = this.freePreviewTrack();
    if (!free) return false;
    this.previewTrack = free;
    const run = ++this.previewSerial;
    void this.connectV2LiveOutput().then((ok) => {
      if (!ok || run !== this.previewSerial || this.previewTrack !== free) return;
      this.setChannelGain(free, 0.8);
      if (this.bridgeDecodedSamplesToV2(free, left, right, sampleRate)) this.v2LiveSink.triggerSampleAligned(free, { loop: false, alignTo: null });
    });
    return true;
  }

  /** Dekodierter Ton einer Adresse (gemeinsamer Zwischenspeicher, nur lesen). */
  public async decodedMusic(url: string): Promise<AudioBuffer | null> {
    const tone = await this.getMusicBuffer(url);
    return (tone as unknown as { get?: () => AudioBuffer | undefined }).get?.() ?? null;
  }

  /** Liefert die aktuell auf einem Track geladene Sample-URL (null = frei). */
  public getTrackSampleUrl(track: TrackType): string | null {
    return this.samplePreview.getTrackSampleUrl(track);
  }

  /** True, wenn auf dem Track bereits ein Sample geladen ist. */
  public isTrackLoaded(track: TrackType): boolean {
    return this.samplePreview.isTrackLoaded(track);
  }

  /** WF-2: Lädt/decodiert eine Musik-URL genau einmal und cached den Buffer. */
  private async getMusicBuffer(url: string): Promise<Tone.ToneAudioBuffer> {
    return this.musicBuffers.get(url);
  }

  /**
   * Kanaldaten einer Musik-URL für den Offline-Bounce durch die Signalkette.
   * Nutzt denselben Cache wie der Realtime-Pfad (`getMusicBuffer`) – es wird
   * nichts erneut geladen und nichts erneut decodiert. Die Kanäle sind KOPIEN:
   * der Bounce darf den gecachten Buffer nicht verändern. `null` = nicht lesbar.
   */
  public async getMusicSampleChannels(url: string): Promise<Float32Array[] | null> {
    try {
      const tone = await this.getMusicBuffer(url);
      const raw = (tone as unknown as { get?: () => AudioBuffer | undefined }).get?.();
      if (!raw) return null;
      const channels: Float32Array[] = [];
      const count = Math.max(1, Number(raw.numberOfChannels) || 1);
      for (let c = 0; c < count; c++) {
        channels.push(new Float32Array(raw.getChannelData(c)));
      }
      return channels;
    } catch (e) {
      console.warn('getMusicSampleChannels fehlgeschlagen:', e);
      return null;
    }
  }

  public async loadTrackSample(track: TrackType, url: string | null) {
    // Auf dem Bus liegt ein Titel: das Sample des Plugins wartet, bis der Bus wieder frei ist.
    if (this.titleTracks.has(track)) { this.parkedSampleUrl.set(track, url); return; }
    this.pendingSampleUrl.set(track, url);
    try { await this.samplePreview.loadTrackSample(track, url); }
    finally { if (this.pendingSampleUrl.get(track) === url) this.pendingSampleUrl.delete(track); }
    // Decks auf diesem Kanal folgen dem neuen Titel (oder werden getrennt).
    this.rebindDecks(track);
  }

  /**
   * P10: Setzt die räumliche Position einer Spur und bindet die gewählte
   * Mehrkanal-Konfiguration (2/4.0/6/8/10/12/14/16/18.x) ein.
   * - Stereo/HRTF-Cue bleibt für Kopfhörer erhalten.
   * - Zusätzlich werden die N Kanal-Gewichte via calculateChannelPan berechnet
   *   und auf die Kanal-GainNodes des N-Kanal-Spatial-Busses geschrieben.
   */
  public setSpatialPosition(track: TrackType, x: number, y: number) {
    this.ensureInitialized();
    this.spatial.setPosition(track, x, y);
  }

  /** Liefert die zuletzt berechneten Kanal-Gewichte (für UI/Visualisierung). */
  public getLastSpatialChannels(): number[] {
    return this.spatial.getLastChannels();
  }

  /**
   * Nicht-destruktiver Spatial-SEND. Der Stereo-/DJ-Mixerkanal bleibt immer
   * mit GLOBAL_MASTER verbunden. Diese Legacy-WebAudio-Quelle ist im V2LiveSink
   * nicht automatisch ein verifizierter hörbarer post-fader-Tap.
   * Dafür wird noch eine eigene V2-AudioGraph-Proxyschnittstelle benötigt.
   */
  public routeChannelToSpatialInput(track: TrackType, target: AudioNode | null): boolean {
    this.ensureInitialized();
    this.ensureChannelNode(track);
    const source = this.channelStrip.panNode(track);
    if (!source?.connect) return false;
    const previous = this.spatialTapTargets.get(track);
    if (previous === target) return true;
    if (target) {
      try { source.connect(target); }
      catch { return false; }
      this.spatialTapTargets.set(track, target);
    } else {
      this.spatialTapTargets.delete(track);
    }
    if (previous) {
      try { source.disconnect?.(previous); } catch { /* alter Tap bereits entfernt */ }
    }
    return true;
  }

  /** Liefert den Eingang des GLOBAL_MASTER-Busses (für Worklet-Ausgang). */
  public getMasterBusInput(): AudioNode | null {
    return (this.masterBuses['GLOBAL_MASTER'] as any)?.input ?? this.masterBuses['GLOBAL_MASTER'] ?? null;
  }

  /** Legt die Mehrkanal-Konfiguration um (z.B. '10.0', '18.2'). */
  public setSpatialSetup(setupId: string) {
    this.spatial.setSetup(setupId);
  }

  public getSpatialSetupId(): string {
    return this.spatial.getSetupId();
  }

  public getSpatialSetups(): SpatialSetup[] {
    return this.spatial.getSetups();
  }

  // ---------------------------------------------------------------------------
  // P2-3/D10: 2.1-Crossover für den Master-Ausgang.
  // DSP-Verarbeitung in `src/core/output/crossover.ts` (Linkwitz-Riley 2. Ordnung),
  // verifiziert durch `tests/crossover.test.ts`. Hier nur der Live-Graph-Umschalter.
  // ---------------------------------------------------------------------------
  /** Master-Ausgabemodus: 2.0 (Stereo) oder 2.1 (Sub getrennt, Xonar U7). */
  public stereoMode: '2.0' | '2.1' = '2.0';
  private master21: { splitter: any; merger: any; hpL: any; hpR: any; lpSub: any; sum: any } | null = null;

  public setStereoMode(mode: '2.0' | '2.1'): void {
    this.stereoMode = mode === '2.1' ? '2.1' : '2.0';
    this.applyMasterOutputRouting();
    // Phase 4: V2-Output-Graph synchron umschalten (falls V2-Sink aktiv/gewünscht).
    // IDEA-2026-10-07-A-F1: Ein verbundener Sink bekommt einen neuen Prozessor.
    // Statt des nackten Reconnects (`setOutputLayout`) den vollständigen
    // Neuaufbau nutzen: Master-Stream- und Capture-Abgriff hängen sofort wieder
    // am neuen Knoten, Patterns/Samples/Synth-Quellen werden abgeglichen, ein
    // laufender Transport startet neu und verankert das Capture-Raster neu.
    if (this.v2LiveSink.isConnected) {
      void this.rebuildV2LiveSink();
    } else {
      this.v2LiveSink.setOutputLayout(this.stereoMode === '2.1' ? '2.1' : 'stereo');
    }
  }

  public getStereoMode(): '2.0' | '2.1' {
    return this.stereoMode;
  }

  /** Baut den 2.1-Master-Ausgang (best effort, live verifiziert auf Xonar U7).
   *  F3: outputGain ist der EINZIGE Ausgangsknoten – in 2.0 geht er auf die
   *  Destination, in 2.1 auf Splitter/Merger. Es gibt keinen zweiten Stereo-Pfad
   *  mehr, der den lokalen mainMonitorGain (davor) umgehen könnte. */
  private applyMasterOutputRouting(): void {
    if (!this.initialized || !this.ctx || typeof this.ctx.createChannelSplitter !== 'function' || !this.outputGain) return;
    try {
      const dest = this.ctx.destination as any;
      const supportsLfe = typeof dest.maxChannelCount === 'number' && dest.maxChannelCount >= 3;

      if (this.stereoMode === '2.0' || !supportsLfe) {
        // Stereo-/Phantom-Betrieb: exakt ein Pfad outputGain → destination.
        if (this.master21) {
          try { this.master21.merger?.disconnect?.(dest); } catch { /* ignore */ }
          try { this.master21.splitter?.disconnect?.(); } catch { /* ignore */ }
          this.master21 = null;
        }
        try { this.outputGain.disconnect(); } catch { /* ignore */ }
        try { this.outputGain.connect(dest); } catch { /* ignore */ }
        return;
      }

      if (this.master21) return; // bereits verdrahtet
      const splitter = this.ctx.createChannelSplitter(2);
      const merger = this.ctx.createChannelMerger(3);
      const hpL = this.ctx.createBiquadFilter();
      const hpR = this.ctx.createBiquadFilter();
      const lpSub = this.ctx.createBiquadFilter();
      const sum = this.ctx.createGain();
      const fc = 90;
      for (const f of [hpL, hpR]) {
        f.type = 'highpass';
        f.frequency.value = fc;
        f.Q.value = 0.7071;
      }
      lpSub.type = 'lowpass';
      lpSub.frequency.value = fc;
      lpSub.Q.value = 0.7071;
      sum.gain.value = 0.5;

      const wire = (from: any, to: any, outIdx = 0, inIdx = 0): void => {
        try { from?.connect?.(to, outIdx, inIdx); } catch { /* ignore */ }
      };
      // Alten Stereo-Pfad vollständig trennen, dann 2.1-Pfad aufbauen.
      try { this.outputGain.disconnect(); } catch { /* ignore */ }
      wire(this.outputGain, splitter);
      wire(splitter, hpL, 0);
      wire(splitter, hpR, 1);
      wire(splitter, sum, 0);
      wire(splitter, sum, 1);
      wire(sum, lpSub);
      wire(hpL, merger, 0, 0);
      wire(hpR, merger, 0, 1);
      wire(lpSub, merger, 0, 2);
      wire(merger, dest);
      this.master21 = { splitter, merger, hpL, hpR, lpSub, sum };
    } catch (err) {
      console.warn('2.1-Routing nicht verfügbar – Stereo-Fallback aktiv.', err);
    }
  }

  /**
   * ON_TOP: Stereo-Master bleibt am Ausgang, Spatial-Bus läuft zusätzlich.
   * SEPARATION: Stereo-Master wird vom Ausgang getrennt → nur noch der
   * N-Kanal-Spatial-Bus ist hörbar (echte Surround-Separation).
   */
  public setSpatialMode(mode: 'ON_TOP' | 'SEPARATION') {
    this.spatial.setMode(mode);
  }

  public getSpatialMode(): 'ON_TOP' | 'SEPARATION' {
    return this.spatial.getMode();
  }
}

export type AudioEngineApi = AudioEngine;

/**
 * Phase 7b: Transparente Terminal-/Plugin-Bridge als Proxy um die AudioEngine.
 * Alle Terminals importieren `audioEngine`; Aufrufe laufen durch diesen Proxy.
 * Im V2-Modus wird vor jedem Methodenaufruf `syncV2FromV1()` ausgeführt, damit
 * UI-Aktionen den V2-Graph aktuell halten (zentrale Umstellung ohne Einzel-Rewrites).
 */
const NO_AUTO_SYNC = new Set(['setPlaybackMode', 'syncV2FromV1', 'dispose']);
function createV2TerminalProxy(engine: AudioEngine): AudioEngineApi {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      const methodName = String(prop);
      return (...args: unknown[]) => {
        if (target.playbackMode === 'v2' && !NO_AUTO_SYNC.has(methodName)) {
          target.syncV2FromV1?.();
        }
        return (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as AudioEngineApi;
}

export const audioEngine = createV2TerminalProxy(new AudioEngine());

// Referenz-Worklets (itSynth/eq/mastering) für den graphbasierten Pfad registrieren.
registerReferenceWorkletSpecs(workletGraphRuntime);

// E2E-/Debug-Hook: erlaubt Playwright, den echten Live-Audio-Status zu prüfen
// (playbackMode, V2LiveSink-Verbindung, Transportzustand).
try {
  if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).__audioMonastry = {
      audioEngine,
    };
  }
} catch {
  /* kein Browser-Kontext (Node-Tests) */
}
