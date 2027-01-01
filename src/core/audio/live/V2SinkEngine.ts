/**
 * audioMONASTRY · V2SinkEngine
 * =============================
 * Backend-unabhängige Render-Engine für den V2-Live-Output-Sink (Phase 1).
 *
 * Sie kapselt eine V2MonitorGraph-Instanz (10 Kanäle + Cue/Main/Monitor) und
 * erzeugt wahlweise einen phasen-kontinuierlichen Testton auf channel1, der
 * durch den kompletten V2-Graph läuft. Der gerenderte Monitor-Block kann
 * anschließend im AudioWorklet direkt auf die AudioContext-Destination
 * geschrieben werden.
 *
 * Phase 4: Der lokale Monitor-Ausgang folgt einem `MonitorRoutingPlan`
 * (MAIN/MON/PLUGIN/MIX) – der MAIN-Bus bleibt davon unverändert.
 *
 * RT-AUDIT-P0-001: Step-/Synth-Trigger starten Stimmen in einem persistenten,
 * vorallokierten Voice-Pool (32 Slots). Jede Stimme klingt über beliebig viele
 * Render-Blöcke aus (Hüllkurve < −80 dB oder max. 2 s) – vorher brach jeder
 * Step nach genau einem 128er-Block (2,67 ms) ab. Der Stimmen-Pfad in
 * `render()` allokiert nicht (vorallokierte Kanal-Puffer, Flags, Ringpuffer);
 * auch das E-Piano wird sample-weise ohne Puffer berechnet, es verbleibt dort
 * also keine Allokation pro Anschlag.
 *
 * Die Klasse enthält KEINE WebAudio-/AudioWorklet-API und ist damit sowohl im
 * AudioWorklet (über den v2SinkProcessor) als auch in Node-Tests nutzbar.
 */
import type { SyntiMessage } from '../../instrument/synti/syntiBank';
import type { DrumPattern } from '../../sampler/drumSequence';
import { V2_CHANNELS, type V2Channel } from '../V2StudioGraph';
import { V2MonitorGraph } from '../V2MonitorGraph';
import { V2OutputGraph } from '../V2OutputGraph';
import { V2Metronome } from './V2Metronome';
import { WorkletWatchdog, PROCESSOR_WATCHDOG_PLUGINS, type ProcessorWatchdogPlugin } from './workletWatchdog';
import { V2PreStereoSpatialBus } from '../../spatial/v2/v2PreStereoSpatialBus';
import type { DemoMotionState, DemoRoom } from '../../spatial/v2/demoMotion';
import type {ClubPlan} from '../../spatial/v2/clubPlanner';
import type {SpatialPcmShared} from '../../spatial/v2/spatialPcmTransport';
import type {SpatialVec2} from '../../spatial/v2/model';
import type { IProcessingContext } from '../types';
import type { MonitorRoutingPlan } from '../monitorRouting';
import type { SfzRegion } from '../../instrument/sfzRegion';
import type { ControlRingBuffers } from './controlRing';
import { phaseDistortionSample } from '../../dsp/phaseDistortion';
import { KeyLockStretcher, RUBBER_BAND_MAX_RATE } from './keyLockStretcher';
import { RubberBandKeyLock, type RubberBandExports } from './rubberBandKeyLock';
import {
  configureElectricPiano,
  createElectricPianoParams,
  electricPianoSample,
  type ElectricPianoOptions,
  type ElectricPianoParams,
} from '../../dsp/electricPiano';
import { ItSynthBank, type InstrumentPitchDef } from '../../instrument/itSynthVoice';

export interface V2SinkMessage {
  /** syntisamplerMONK (`synti`): Nachricht an den Klangerzeuger des Plugins. */
  synti?: SyntiMessage;
  /** drumsamplerMONK (`drum-pattern`): Muster des Halters; `null` = keins. */
  drums?: DrumPattern | null;
  /** Folger: Position ohne Klick-Angleich – Muster eigener Quellen müssen auf der echten Uhr liegen. */
  sourcePosition?: number;
  type: 'test-tone' | 'gain-db' | 'pan' | 'channel-filter' | 'channel-eq' | 'master-gain' | 'transport' | 'pattern'
    | 'synti'
    /** Drum-Kit: mehrstimmiger Einzelklang aus dem Sample-Pool auf einem Bus. */
    | 'one-shot'
    | 'drum-pattern'
    /** Quellkanäle, die dieses Gerät liefert (Muster eines Folgers). */
    | 'own-sources'
    | 'sample-load' | 'sample-assign' | 'sample-unload' | 'sample-patch' | 'sample-trigger' | 'sample-stop' | 'synth-source'
    /** DJ-Deck: Rate einer laufenden Sample-Stimme ohne Positionssprung, Loop-Bereich setzen/lösen. */
    | 'sample-rate' | 'sample-loop' | 'sample-keylock'
    /** F2: Rubber-Band-WASM (Rohdaten) für Key Lock (Instanziierung im Port-Handler). */
    | 'keylock-wasm'
    | 'sfz-regions' | 'sfz-note-on' | 'sfz-note-off' | 'sfz-control' | 'monitor-plan' | 'output-layout'
    /** TODO 2.1: FX-Send/Return wie Backend-Main (Pult-Send je Kanal, Makro 2, effectMONK). */
    | 'channel-send' | 'send-macro' | 'send-effect'
    /** TODO 3.5 Lücke 5: Spatial-Return wie Backend-Main. */
    | 'spatial-return'
    /** TODO 3.5 (a)–(c): dspMONK je Quelle, Makro 1, Pult-Master-Fader wie Backend-Main. */
    | 'source-dsp' | 'master-macro-filter' | 'desk-master'
    | 'master-eq-bands' | 'master-eq-compare' | 'master-compare' | 'master-dsp' | 'master-dsp-oversampling' | 'master-fx' | 'master-dynamics' | 'master-mastering'
    /** TODO 3.5: Backend-Main-Limiter im Monitor nachbilden. */
    | 'master-limiter'
    /** TODO K1: Watchdog-Bypass eines Kanals per Nutzeraktion aufheben. */
    | 'watchdog-reset'
    | 'mute' | 'synth-trigger' | 'master-mod-matrix' | 'master-reverb' | 'control-ring'
    | 'it-config' | 'it-note-on' | 'it-note-off' | 'it-all-off' | 'it-automate'
    /** RT-AUDIT-P0-005: Worklet → Main: Mess-SAB einmalig übergeben. */
    /** AUDIO-P0-BEATMATCH-B1: Time-Stretch, Key-Lock, Phase-Lock */
    | 'time-stretch' | 'key-lock' | 'phase-lock'
    | 'meter-sab' | 'spatial-pcm-transport' | 'spatial-pcm-disable' | 'spatial-track-position' | 'spatial-demo' | 'spatial-plan' | 'spatial-channel-gains'
    /** TODO 2.6 I1/I3: lokales Metronom (an/aus, Lautstärke) und Taktart. */
    | 'metronome'
    /** TODO 2.6 I2: Count-in scharf schalten/abbrechen (Main → Worklet), Schlag/Start (Worklet → Main). */
    | 'count-in'
    /** TODO J2: Punch-out-Marke (Main → Worklet), Erreichen (Worklet → Main). */
    | 'frame-mark'
    /** TODO 2.6 I1: Nur-Lese-Folger der gemeinsamen Master-Clock (Nicht-Halter). */
    | 'follow-transport'
    /** TODO 2.6 I4: Tempo-Map (Wechsel als absolute 16tel-Positionen). */
    | 'tempo-map';
  tempoCount?: number;
  tempoStarts?: number[];
  tempoBpms?: number[];
  tempoNums?: number[];
  tempoDens?: number[];
  /** TODO 2.6 I1: Folger-Position (absolute 16tel) am Kontext-Frame `followFrame`. */
  followPosition?: number;
  followFrame?: number;
  /** RT-AUDIT-P0-005: Mess-SAB (Worklet → Main). */
  sab?: SharedArrayBuffer;
  /** DSP-P1-OVS-001: Oversampling-Faktor des Master-DSP-Saettigers (1 | 2 | 4). */
  factor?: number;
  /** RT-AUDIT-P1-010 (Schritt 2): Steuer-Ring (SharedArrayBuffer, nur bei crossOriginIsolated). */
  ring?: ControlRingBuffers;
  active?: boolean;
  freq?: number;
  amplitude?: number;
  channel?: V2Channel;
  db?: number;
  pan?: number;
  /** mixerMONK `channel-eq`: DJ-Kanal-EQ in dB (−26…+6, 0 = Bypass). */
  low?: number;
  mid?: number;
  high?: number;
  value?: number;
  playing?: boolean;
  bpm?: number;
  swing?: number;
  gate?: number;
  stepCount?: 16 | 32;
  /**
   * AUDIO-2026-11-06-002: Transportepoch. `startTransport` zaehlt sie hoch und
   * schickt sie mit; der Prozessor gibt sie in `step`/`transport-started`
   * zurueck (dort heisst das Feld `epoch`), damit der Main-Thread Meldungen
   * eines bereits gestoppten Laufs verwerfen kann.
   */
  transportEpoch?: number;
  /** TODO 2.6 I1/I3: `metronome`-Nachricht. */
  metronomeEnabled?: boolean;
  metronomeVolume?: number;
  timeSignature?: string;
  /** TODO 2.6 I2: 1|2 = Vorzähler-Takte, 0 = abbrechen. */
  countInBars?: number;
  /** TODO J2: hörbarer Kontext-Frame der Marke; fehlt → aufheben. */
  markFrame?: number;
  steps?: boolean[];
  /**
   * RT-AUDIT-P1-010: Sample-Pool. `sample-load {id, left, right, sourceRate}`
   * kommt MIT Transfer-Liste (kein Klonen im Audio-Thread), danach ordnet
   * `sample-assign {channel, id}` das Sample einem Kanal zu; `sample-unload {id}`
   * gibt es frei. Die frühere `sample-set`-Nachricht (Arrays pro Kanal, ohne
   * Transfer) gibt es nicht mehr.
   */
  id?: string;
  /** `own-sources`: Quellkanäle, die dieses Gerät liefert. */
  ownSources?: V2Channel[];
  left?: Float32Array;
  right?: Float32Array | null;
  sourceRate?: number;
  loop?: boolean;
  rate?: number;
  offset?: number;
  /** F2: Key Lock einer Deck-Stimme (`sample-keylock`). */
  keyLock?: boolean;
  /** F2: `keylock-wasm` – Rohdaten des Rubber-Band-Moduls. */
  wasm?: ArrayBuffer;
  /**
   * D1: Deck-Stimme (0 = links, 1 = rechts) für `sample-trigger`/`-stop`/
   * `-rate`/`-loop`/`-keylock`. Ohne Angabe gilt die Kanal-Sample-Stimme.
   */
  deck?: number;
  /** DJ-Deck-Loop-Bereich in Sekunden (`sample-trigger`, `sample-loop`). */
  loopStart?: number;
  loopEnd?: number;
  /** `sample-trigger`: erst starten, wenn die Stimme dieses Kanals die Stelle `position` (s) erreicht. */
  alignTo?: { channel: V2Channel; deck?: number; position: number };
  /** `sample-trigger`: sample-genauer Start-Offset im nächsten Render-Block (0..bufferSize-1). */
  startSample?: number;
  /** `sample-patch`: erster Frame, den `left`/`right` im geladenen Sample ersetzen. */
  at?: number;
  /**
   * RT-AUDIT-P1-010: `sfz-regions` – im Main-Thread geparste Regionen-Tabelle;
   * `sources` kommen per Transfer. Kein SFZ-Text mehr im Audio-Thread.
   */
  regions?: SfzRegion[];
  sources?: Record<string, Float32Array>;
  /** `sfz-control`: MIDI-Pitchbend in Halbtönen und Lautstärkefaktor (CC7×CC11). */
  bendSemis?: number;
  exprGain?: number;
  note?: number | string;
  velocity?: number;
  plan?: MonitorRoutingPlan;
  spatialPlan?:ClubPlan;
  /** Mute/Solo je Spatial-Busskanal (0..1). */
  spatialGains?:number[];
  shared?:SpatialPcmShared;
  position?:SpatialVec2;
  /** spatialMONK Demo: Session-Zustand, Raum, Start in AudioContext-Sekunden. */
  demo?:DemoMotionState|null;
  demoRoom?:DemoRoom|null;
  demoStartAudioSec?:number;
  layoutId?: string;
  // AUDIO-P0-001: Synth-Stimme + Mute
  voice?: V2SynthVoice;
  muted?: boolean;
  // FEAT-P3-002: Parameter der optionalen Quellen (Phase-Distortion/E-Piano)
  amount?: number;
  modIndex?: number;
  // AUDIO-P0-004: Master-Processing-Payloads
  /** TODO 2.4 A2: `master-eq-bands` – 10 Haupt-EQ-Gains (dB, SSOT-Reihenfolge). */
  gains?: number[];
  /** TODO 2.4 B3: `master-eq-bands` – Vorpegel in dB (≤ 0). */
  preampDb?: number;
  /** TODO 2.4 C2: `master-eq-bands` – Filtertyp je Band (10, SSOT-Reihenfolge). */
  types?: string[];
  /** TODO 2.4 C2: `master-eq-bands` – Steilheit je Band (12/24/36/48 dB/Okt.). */
  slopes?: number[];
  /** TODO 2.4 C3: `master-eq-bands` – Kanalmodus je Band (stereo/mid/side/left/right). */
  channels?: string[];
  /** TODO 2.4 C4: `master-eq-bands` – Entwurf der Glocken (`'matched'` = analog-genau, sonst RBJ). */
  design?: string;
  /** TODO 2.4 C1: `master-eq-compare` – Vergleichs-Pegel (dB, ±12) und Delta-Solo. */
  compareGainDb?: number;
  deltaSolo?: boolean;
  /** TODO J6: `master-compare` – A (Bypass des Mastering) im lokalen Monitor. */
  compareBypass?: boolean;
  cutoff?: number;
  resonance?: number;
  depth?: number;
  drive?: number;
  /** Makro 1: Master-Hochpass in Hz (≤ 20 = aus), Teil von 'master-dsp'. */
  highpass?: number;
  wet?: number;
  /** TODO 3.5 `spatial-return`: spatialMONK pan/width und Sends je Kanal. */
  spatialPan?: number;
  spatialWidth?: number;
  sourceSends?: number[];
  /** TODO 3.5 (a) `source-dsp`: dspMONK `backendMain`-Parameter und Epoche (Halter/Delegation). */
  dspParams?: Record<string, unknown>;
  dspEpoch?: string;
  /** TODO 2.1 `send-effect`: Bitcrusher-Parameter des effectMONK. */
  bits?: number;
  sampleReduction?: number;
  feedback?: number;
  enabled?: boolean;
  threshold?: number;
  ratio?: number;
  makeup?: number;
  ceiling?: number;
  /** TODO 3.5: master-limiter – masterMONK `backendMain`-Settings (Backend-Main-Limiter). */
  parameters?: unknown;
  // FEAT-P3-002: optionale DSP-Bausteine (Mod-Matrix + HQ-Reverb)
  modEnabled?: boolean;
  modRate?: number;
  modDepth?: number;
  reverbEnabled?: boolean;
  reverbMix?: number;
  reverbDecayS?: number;
  reverbDamping?: number;
  reverbSizeScale?: number;
  // itSynth (RT-AUDIT-P0-006)
  def?: InstrumentPitchDef;
  fast?: boolean;
  param?: string;
  rampTime?: number;
}

/** Ein sample-genau getriggerter Step-Burst innerhalb eines Render-Blocks. */
export interface V2StepRenderEvent {
  track: V2Channel;
  /** Sample-Offset innerhalb des aktuellen Blocks (0..bufferSize-1). */
  startSample: number;
  /** Velocity 0..1 (Amplitude). */
  velocity: number;
  /** Grundfrequenz des Bursts in Hz. */
  freq: number;
}

/** Optionen für einen V2-Sample-Trigger (Phase 3). */
export interface V2SampleTriggerOptions {
  loop?: boolean;
  /** Playback-Rate (1 = Originaltempo). */
  rate?: number;
  /** Start-Offset in Sekunden. */
  offset?: number;
  /**
   * RT-AUDIT-P0-001 (Nebenbefund): Startsample innerhalb des NÄCHSTEN
   * Render-Blocks (0..bufferSize-1). Step-getriggerte Samples starten damit
   * sample-genau am Step statt am Blockanfang. Default 0.
   */
  startSample?: number;
  /**
   * Loop-Bereich in Sekunden (nur mit `loop`). Fehlt er oder ist
   * `loopEnd <= loopStart`, schleift die ganze Datei wie bisher.
   */
  loopStart?: number;
  loopEnd?: number;
}

interface V2LoadedSample {
  left: Float32Array;
  right?: Float32Array;
  sourceRate: number;
}

/**
 * Playback-Zustand je Kanal. Das Objekt wird EINMAL je Kanal angelegt
 * (`setSampleBuffer`, außerhalb des Render-Pfads) und bei jedem Trigger nur
 * mutiert – vorher entstand pro Trigger ein `{...sample}`-Objekt.
 */
interface V2SamplePlaybackState extends V2LoadedSample {
  playing: boolean;
  loop: boolean;
  rate: number;
  /** Leseposition in Source-Samples. */
  position: number;
  /** Ausstehender (Re-)Start im nächsten Block: Startsample, −1 = keiner. */
  pendingStart: number;
  pendingPosition: number;
  pendingLoop: boolean;
  pendingRate: number;
  /** Loop-Bereich in Source-Samples; loopEnd <= loopStart = ganze Datei. */
  loopStart: number;
  loopEnd: number;
  /** F2: Key Lock (Tempo ohne Tonhöhe) angefordert. */
  keyLock: boolean;
  /** F2: Anteil des Stretch-Signals 0..1 (Überblendung beim Umschalten). */
  stretchMix: number;
  /** F2: WSOLA-Stretcher, einmal je Kanal außerhalb des Render-Pfads angelegt. */
  stretcher: KeyLockStretcher;
  /** F2: Rubber-Band-Stretcher (R3), für Decks angelegt, sobald WASM geladen ist; sonst WSOLA. */
  rubberBand?: RubberBandKeyLock | null;
}

/** F2: Überblendlänge beim Umschalten normal ↔ Key Lock (Samples). */
const KEY_LOCK_XFADE_SAMPLES = 256;

/** D1: Stimme eines DJ-Decks mit eigenen Render-Puffern (vorab angelegt). */
interface V2DeckVoiceSlot {
  /** Kanal, in dessen Zug das Deck gemischt wird; −1 = keiner. */
  channelIdx: number;
  state: V2SamplePlaybackState;
  outL: Float32Array;
  outR: Float32Array;
  mono: Float32Array[];
  stereo: Float32Array[];
}

const EMPTY_SAMPLE = new Float32Array(0);

function createDeckSlot(ctxRate: number): V2DeckVoiceSlot {
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  return {
    channelIdx: -1,
    state: {
      left: EMPTY_SAMPLE,
      sourceRate: 48000,
      playing: false,
      loop: false,
      rate: 1,
      position: 0,
      pendingStart: -1,
      pendingPosition: 0,
      pendingLoop: false,
      pendingRate: 1,
      loopStart: 0,
      loopEnd: 0,
      keyLock: false,
      stretchMix: 0,
      stretcher: new KeyLockStretcher(ctxRate),
    },
    outL,
    outR,
    mono: [outL],
    stereo: [outL, outR],
  };
}

/** Konfigurierbare Synthese-/Step-Quelle je Kanal (Synth-Source-Registry). */
export type V2SynthVoice = 'kick' | 'hat' | 'clap' | 'bass' | 'lead' | 'phase' | 'epiano';

export interface V2SynthSourceConfig {
  freq: number;
  /** AUDIO-P0-001: Synthese-Stimme je Kanal (Rollen-Default statt 440-Hz-Sinus). */
  voice: V2SynthVoice;
  /** FEAT-P3-002: Phase-Distortion-Tiefe 0..1 (nur `voice === 'phase'`). */
  amount?: number;
  /** FEAT-P3-002: FM-Index (nur `voice === 'epiano'`). */
  modIndex?: number;
}

/** AUDIO-P0-001: Rollen-Default-Stimmen je V2-Kanal (V1-Parität kick/hat/clap/bass). */
const ROLE_VOICE: Partial<Record<V2Channel, V2SynthVoice>> = {
  channel1: 'kick',
  channel2: 'lead',
  channel3: 'hat',
  channel4: 'lead',
  channel5: 'lead',
  channel6: 'lead',
  channel7: 'lead',
  channel8: 'bass',
};

const ROLE_FREQ: Partial<Record<V2Channel, number>> = {
  channel1: 50,   // kick
  channel2: 440,
  channel3: 6000, // hat
  channel4: 440,
  channel5: 440,
  channel6: 440,
  channel7: 440,
  channel8: 55,   // bass
};

const DEFAULT_TEST_FREQ = 440;
const DEFAULT_TEST_AMPLITUDE = 0.2;
const SILENCE_CHANNEL_COUNT = 1;

// ---------------------------------------------------------------------------
// RT-AUDIT-P0-001: persistenter Voice-Pool
// ---------------------------------------------------------------------------
/** Feste Anzahl vorallokierter Stimmen (Voice-Stealing ab der 33.). */
export const V2_MAX_VOICES = 32;
/** Stimme endet, sobald die Hüllkurve (inkl. Velocity) darunter fällt (−80 dB). */
const VOICE_SILENCE_THRESHOLD = 1e-4;
/** Maximale Stimmdauer in Sekunden (davor 64-Sample-Ausblendung). */
const VOICE_MAX_DURATION_S = 2;
/** Länge der linearen Ausblendung (Mono-Retrigger, Mute, Maximaldauer). */
export const V2_VOICE_FADE_SAMPLES = 64;
/** Kapazität des Ringpuffers für ausstehende Synth-Trigger (Pads/Steps). */
const PENDING_TRIGGER_CAPACITY = 64;

/** Stimmen als kleine Ganzzahlen – kein String-Vergleich im Sample-Loop. */
const VOICE_KICK = 0;
const VOICE_HAT = 1;
const VOICE_CLAP = 2;
const VOICE_BASS = 3;
const VOICE_LEAD = 4;
const VOICE_PHASE = 5;
const VOICE_EPIANO = 6;

function voiceKindOf(voice: V2SynthVoice): number {
  switch (voice) {
    case 'kick': return VOICE_KICK;
    case 'hat': return VOICE_HAT;
    case 'clap': return VOICE_CLAP;
    case 'bass': return VOICE_BASS;
    case 'phase': return VOICE_PHASE;
    case 'epiano': return VOICE_EPIANO;
    default: return VOICE_LEAD;
  }
}

/**
 * RT-AUDIT-P1-009: 4-Punkt-Hermite-Interpolation (Olli Niemitalo, "4-point,
 * 3rd-order Hermite") für die Ratenumsetzung im Sample-Player. Liest die
 * Nachbarn `idx−1, idx, idx+1, idx+2`; `t` ist der Nachkommaanteil der
 * Leseposition (0..1) zwischen `idx` und `idx+1`.
 *
 *   c = (y1 − y−1) · 0,5
 *   v = y0 − y1
 *   w = c + v
 *   a = w + v + (y2 − y0) · 0,5
 *   b = w + a
 *   y(t) = ((a·t − b)·t + c)·t + y0
 *
 * Randbehandlung: im Loop wird zyklisch innerhalb des Loop-Bereichs [lo, hi)
 * gewickelt (ganze Datei: 0..len), sonst am Pufferende auf das jeweils äußerste
 * Sample geklemmt (kein Sprung auf 0 → kein Klick).
 */
function hermite4(buf: Float32Array, idx: number, t: number, loop: boolean, len: number, lo = 0, hi = len): number {
  let im1: number, ip1: number, ip2: number;
  if (loop && hi > lo && idx >= lo && idx < hi) {
    // D1: Nachbarn innerhalb des Loop-Bereichs [lo, hi) wickeln – am Rand
    // liest die Interpolation so dieselben Samples wie nach dem Rücksprung.
    im1 = idx - 1 < lo ? hi - 1 : idx - 1;
    ip1 = idx + 1 >= hi ? lo + (idx + 1 - hi) % (hi - lo) : idx + 1;
    ip2 = idx + 2 >= hi ? lo + (idx + 2 - hi) % (hi - lo) : idx + 2;
  } else {
    im1 = idx > 0 ? idx - 1 : 0;
    ip1 = idx + 1 < len ? idx + 1 : len - 1;
    ip2 = idx + 2 < len ? idx + 2 : len - 1;
  }
  const ym1 = buf[im1];
  const y0 = buf[idx];
  const y1 = buf[ip1];
  const y2 = buf[ip2];
  const c = (y1 - ym1) * 0.5;
  const v = y0 - y1;
  const w = c + v;
  const a = w + v + (y2 - y0) * 0.5;
  const b = w + a;
  return ((a * t - b) * t + c) * t + y0;
}

/**
 * Ein Voice-Slot. Alle Felder sind Zahlen/Booleans (monomorph, keine
 * Allokation beim Wiederverwenden); der E-Piano-Parametersatz wird einmal je
 * Slot angelegt und bei jedem Anschlag nur neu befüllt.
 */
class V2Voice {
  active = false;
  /** Kanalindex in `V2_CHANNELS`. */
  channelIdx = 0;
  kind = VOICE_LEAD;
  /** Startreihenfolge (für Voice-Stealing: kleinster Wert = älteste Stimme). */
  serial = 0;
  freq = 440;
  baseFreq = 440;
  /** Velocity-Amplitude (0..0,8). */
  amp = 0;
  decay = 18;
  phaseAmount = 0.6;
  phase = 0;
  /** Verstrichene Samples seit Anschlag. */
  elapsed = 0;
  noiseState = 1;
  noiseHp = 0;
  /** Kanal, dessen Klangrolle die Stimme spielt (Kick/Bass lösen nur ihre eigene Rolle ab). */
  roleIdx = 0;
  /** Eigener One-Pole-Lowpass-Zustand (vorher EIN globaler Zustand für alle Stimmen). */
  bassFilter = 0;
  /** Startsample im ersten Block (danach 0). */
  startOffset = 0;
  /** Ausblendung beginnt bei diesem Sample des aktuellen Blocks (−1 = keine angefordert). */
  fadeStart = -1;
  /** Verbleibende Ausblend-Samples (> 0 = blendet gerade aus). */
  fadeLeft = 0;
  readonly piano: ElectricPianoParams = createElectricPianoParams();
}

export class V2SinkEngine {
  readonly studio: V2MonitorGraph;
  /** TODO 2.6 I1: lokaler Metronom-Klick (nur Monitor, nie Main). */
  readonly metronome: V2Metronome;
  readonly outputGraph: V2OutputGraph;
  private spatialSourceBus:V2PreStereoSpatialBus|null=null;
  private spatialSourceFrame:readonly Float32Array[]|null=null;

  /** Opt-in pre-stereo per-source spatial tap, independent of physical sink layout. */
  configureSpatialSourceBus(plan:ClubPlan|null):void{
    const previous=this.spatialSourceBus;
    this.spatialSourceBus=plan?new V2PreStereoSpatialBus(plan):null;
    // Andere Satellitenzahl im laufenden Betrieb: Quellen bleiben, wo sie sind.
    if(previous)this.spatialSourceBus?.adoptSources(previous);
    this.spatialSourceFrame=null;
  }
  setSpatialTrackPosition(track:V2Channel,position:SpatialVec2):void{
    if(!this.spatialSourceBus)throw new Error('Spatial source bus not configured');
    this.spatialSourceBus.setTrackPosition(track,position);
  }
  /** Demo-Bahn sample-genau im Audio-Thread (siehe V2PreStereoSpatialBus.setDemoMotion). */
  setSpatialDemoMotion(track:V2Channel,state:DemoMotionState|null,room:DemoRoom|null,elapsedSec:number,sampleRate:number):void{
    if(!this.spatialSourceBus)throw new Error('Spatial source bus not configured');
    this.spatialSourceBus.setDemoMotion(track,state,room,elapsedSec,sampleRate);
  }
  /** Raumplan tauschen (gleiche Kanalzahl; Nachricht, nie im Render). */
  setSpatialSourcePlan(plan:ClubPlan):void{
    if(!this.spatialSourceBus)throw new Error('Spatial source bus not configured');
    this.spatialSourceBus.setPlan(plan);
  }
  setSpatialChannelGains(gains:ArrayLike<number>,sampleRate:number):void{
    if(!this.spatialSourceBus)throw new Error('Spatial source bus not configured');
    this.spatialSourceBus.setChannelGains(gains,sampleRate);
  }
  getSpatialSourceFrame():readonly Float32Array[]|null{return this.spatialSourceFrame;}


  private testToneActive = false;
  private freq = DEFAULT_TEST_FREQ;
  private amplitude = DEFAULT_TEST_AMPLITUDE;
  private phase = 0;
  private currentTime = 0;
  private lastBlockSize = 0;
  private outputLayoutId = 'stereo';
  /** Wiederverwendeter Stille-Buffer (keine Allokation im inaktiven Hot-Path). */
  private silenceBuffer = new Float32Array(0);
  /** Vorallokiertes Ein-Element-Array `[silenceBuffer]` für `setSourceBuffer`. */
  private silenceBlock: Float32Array[] = [this.silenceBuffer];
  /** RT-AUDIT-P0-001: persistenter, vorallokierter Voice-Pool. */
  private readonly voices: V2Voice[] = [];
  private voiceSerial = 0;
  /** Vorallokierter Mono-Mischpuffer je Kanal + Ein-Element-Array für `setSourceBuffer`. */
  private voiceBuffers: Float32Array[] = [];
  private voiceBlocks: Float32Array[][] = [];
  /** Kanal hat im aktuellen Block mind. eine aktive Stimme (Index = V2_CHANNELS). */
  private readonly voiceOnChannel: boolean[] = [];
  /** Kanal ist im aktuellen Block bereits belegt (ersetzt das frühere `new Set()`). */
  private readonly channelUsed: boolean[] = [];
  /** Vorallokierte Sample-Render-Puffer je Kanal (mono/stereo). */
  private sampleOutL: Float32Array[] = [];
  private sampleOutR: Float32Array[] = [];
  private sampleBlockMono: Float32Array[][] = [];
  private sampleBlockStereo: Float32Array[][] = [];
  /**
   * RT-AUDIT-P0-002: vorallokierter Testton-Puffer + Ein-Element-Block (vorher
   * pro Block `new Float32Array` + `[tone]`) und Stille-Stereo-Rückfall.
   */
  private toneBuffer = new Float32Array(0);
  private toneBlock: Float32Array[] = [this.toneBuffer];
  private silentStereo: Float32Array[] = [new Float32Array(0), new Float32Array(0)];
  /** AUDIO-P0-003: vorallokierter Buffer-Pool für Render-Blöcke.
   * Eliminiert per-Block Float32Array-Allokationen im Audio-Thread.
   * Pool-Einträge sind Schlüssel=Blockgröße (auf 2er-Potenz gerundet),
   * Werte=Array wiederverwendbarer Puffer. */
  private renderBufferPool: Map<number, Float32Array[]> = new Map();
  /** Extern erzeugte Blöcke (z. B. SFZ) je Kanalindex für den nächsten Render. */
  private readonly externalBlocks: (Float32Array[] | null)[] = [];
  /** Ringpuffer ausstehender Synth-Trigger (Pads/Instruments/Steps). */
  private readonly pendingChannel = new Int32Array(PENDING_TRIGGER_CAPACITY);
  private readonly pendingStart = new Int32Array(PENDING_TRIGGER_CAPACITY);
  private readonly pendingVelocity = new Float64Array(PENDING_TRIGGER_CAPACITY);
  /** Frequenz des Triggers; NaN = registrierte Quelle bzw. Rollen-Default. */
  private readonly pendingOutput = new Uint8Array(PENDING_TRIGGER_CAPACITY);
  private readonly pendingFreq = new Float64Array(PENDING_TRIGGER_CAPACITY);
  private pendingHead = 0;
  private pendingCount = 0;
  /** Wiederverwendetes Optionsobjekt für `configureElectricPiano`. */
  private readonly pianoOptions: ElectricPianoOptions = { sampleRate: 48000, modIndex: 2.4, gain: 1 };
  /** Hochgeladene Sample-Quellen je Kanal (Phase 3). */
  private readonly sampleBuffers = new Map<V2Channel, V2LoadedSample>();
  /** Aktive Sample-Playback-Zustände je Kanal. */
  private readonly samplePlayback = new Map<V2Channel, V2SamplePlaybackState>();
  /**
   * D1: eigene Stimme je DJ-Deck (0 = links, 1 = rechts), vorab angelegt.
   * Sie wird in den Kanalzug ihres Kanals gemischt (vor Filter/Gain/Pan, also
   * gleicher Monitor und gleicher Backend-Main-Quellabgriff), ist aber von der
   * Kanal-Sample-Stimme (`triggerEvent`/Pads) und vom anderen Deck getrennt.
   */
  private readonly deckVoices: V2DeckVoiceSlot[];
  /** Kanal-Sample-Stimme hat in diesem Block in sampleOut* geschrieben. */
  private readonly sampleOnChannel: boolean[] = [];
  /** sampleOut* des Kanals ist in diesem Block stereo. */
  private readonly sampleStereo: boolean[] = [];
  /** Synth-/Step-Quellen je Kanal (Phase 3, V2-Source-Registry). */
  private readonly synthSources = new Map<V2Channel, V2SynthSourceConfig>();
  /** AUDIO-P0-001: stummgeschaltete Kanäle (V1-Mute-Parität). */
  private readonly mutedChannels = new Set<V2Channel>();

  /** Last rendered left channel buffer (for metering). */
  private _lastLeftChannel: Float32Array = new Float32Array(0);
  /** Last rendered right channel buffer (for metering). */
  private _lastRightChannel: Float32Array = new Float32Array(0);

  /** itSynth bank for instrument playback on channel4 (RT-AUDIT-P0-006). */
  readonly itSynth = new ItSynthBank();

  /** AUDIO-P0-003: Holt einen wiederverwendbaren Render-Puffer aus dem Pool.
   * Erzeugt den Pool-Lauf bei Bedarf einmalig, danach nur Wiederverwendung.
   * Wichtig: Der Rückgabepuffer MUSS vor dem nächsten Aufruf fertig sein –
   * die Engine hält alle Puffer persistent (keine Rückgabe während Nutzung). */
  private getRenderPool(length: number): Float32Array {
    const key = Math.pow(2, Math.ceil(Math.log2(Math.max(1, length))));
    let pool = this.renderBufferPool.get(key);
    if (!pool) {
      // AUDIO-P0-003: Pool-Buffer präinitialisieren (4 Puffer pro Blockgröße).
      // Wird im Konstruktor für die Standard-Blockgröße 128 erledigt, um
      // GC-Pausen im Render-Pfad zu vermeiden. Nur bei ungewöhnlichen
      // Blockgrößen (z. B. 256/512) wird hier noch nachallociert.
      pool = [];
      for (let i = 0; i < 4; i++) pool.push(new Float32Array(length));
      this.renderBufferPool.set(key, pool);
    }
    // Puffer aus dem Pool entleihen (Shift). Das Array bleibt als
    // dauerhafte Puffer-Sammlung erhalten; entliehne Puffer werden
    // nicht zurückgegeben, sondern bleiben in Benutzung (persistent).
    const buf = pool.shift();
    if (buf) return buf;
    // Fallback (sollte nie passieren): neu anlegen
    return new Float32Array(length);
  }

  /** TODO K1: NaN/Dauer-Clipping-Watchdog je Quellkanal (Bypass bis Nutzer-Reset). */
  readonly watchdog: WorkletWatchdog;

  /** TODO K1: Watchdog-Bypass eines Kanals aufheben (nur explizite Nutzeraktion). */
  resetWatchdog(channel: string): void {
    if ((PROCESSOR_WATCHDOG_PLUGINS as readonly string[]).includes(channel)) {
      this.studio.resetProcessorWatchdog(channel as ProcessorWatchdogPlugin);
      return;
    }
    this.watchdog.reset(V2_CHANNELS.indexOf(channel as V2Channel));
  }

  /** F2: geladenes Rubber-Band-WASM (null = WSOLA-Rückfall). */
  private keyLockRubberBand: RubberBandExports | null = null;
  private readonly ctxSampleRate: number;

  constructor(sampleRate = 48000, blockSize = 128) {
    this.ctxSampleRate = sampleRate;
    this.deckVoices = [createDeckSlot(sampleRate), createDeckSlot(sampleRate)];
    this.watchdog = new WorkletWatchdog(V2_CHANNELS.length, sampleRate, blockSize);
    this.studio = new V2MonitorGraph(sampleRate, blockSize);
    this.metronome = new V2Metronome(sampleRate);
    this.outputGraph = new V2OutputGraph(sampleRate);
    this.lastBlockSize = blockSize;
    for (let v = 0; v < V2_MAX_VOICES; v++) this.voices.push(new V2Voice());
    for (let c = 0; c < V2_CHANNELS.length; c++) {
      this.voiceOnChannel.push(false);
      this.channelUsed.push(false);
      this.sampleOnChannel.push(false);
      this.sampleStereo.push(false);
      this.externalBlocks.push(null);
    }
    this.allocateChannelBuffers(blockSize);
  }

  /** Anzahl aktuell klingender Stimmen im Voice-Pool (Diagnose/Tests). */
  get activeVoiceCount(): number {
    let n = 0;
    for (let v = 0; v < this.voices.length; v++) if (this.voices[v].active) n++;
    return n;
  }

  get isTestToneActive(): boolean {
    return this.testToneActive;
  }

  /** Last rendered left channel buffer (for metering). */
  get lastLeftChannel(): Float32Array {
    return this._lastLeftChannel;
  }

  /** Last rendered right channel buffer (for metering). */
  get lastRightChannel(): Float32Array {
    return this._lastRightChannel;
  }

  /** Schaltet den V2-Testton auf channel1 ein/aus. */
  setTestTone(active: boolean, freq = DEFAULT_TEST_FREQ, amplitude = DEFAULT_TEST_AMPLITUDE): void {
    this.testToneActive = active;
    if (active) {
      this.freq = Number.isFinite(freq) && freq > 0 ? Math.max(20, Math.min(20000, freq)) : DEFAULT_TEST_FREQ;
      this.amplitude = Number.isFinite(amplitude) ? Math.max(0, Math.min(0.9, amplitude)) : DEFAULT_TEST_AMPLITUDE;
    }
  }

  /** Setzt den Kanal-Gain in dB auf der V2-Graph-Instanz. */
  setChannelGainDb(channel: V2Channel, db: number): void {
    this.studio.setGainDb(channel, db);
  }

  /** Setzt das Stereo-Pan (-1..1) auf der V2-Graph-Instanz. */
  setChannelPan(channel: V2Channel, pan: number): void {
    this.studio.setPan(channel, pan);
  }

  /** mixerMONK: DJ-Kanalfilter (-1..1, Mitte = Bypass) auf der V2-Graph-Instanz. */
  setChannelFilter(channel: V2Channel, value: number): void {
    this.studio.setFilter(channel, value);
  }

  /** mixerMONK: DJ-Kanal-EQ Hi/Mid/Low in dB (0 = Bypass) auf der V2-Graph-Instanz. */
  setChannelEq(channel: V2Channel, low: number, mid: number, high: number): void {
    this.studio.setChannelEq(channel, low, mid, high);
  }

  /** Setzt den Master-Gain (linear, 0..2) auf der V2-Graph-Instanz. */
  setMasterGain(value: number): void {
    this.studio.setMasterGain(value);
  }

  // -------------------------------------------------------------------------
  // AUDIO-P0-004: Master-Processing-Setter
  // -------------------------------------------------------------------------

  /** TODO 2.4 A2: Haupt-EQ (eqMONK); ungültige Sätze werden verworfen (`false`). */
  setMasterEqBands(gains: ArrayLike<number>, preampDb?: number, types?: ArrayLike<unknown> | null, slopes?: ArrayLike<unknown> | null, channels?: ArrayLike<unknown> | null, design?: unknown): boolean {
    return this.studio.setMasterEqBands(gains, preampDb, types, slopes, channels, design);
  }

  /** TODO J6: A/B des masterMONK (nur lokaler Monitor). */
  setMasterCompare(bypass: boolean, gainDb: number): void {
    this.studio.setMasterCompare(bypass, gainDb);
  }

  /** TODO 2.4 C1: Vergleichs-Pegel/Delta-Solo des Haupt-EQ (nur lokaler Monitor). */
  setMasterEqCompare(gainDb: number, deltaSolo: boolean): void {
    this.studio.setMasterEqCompare(gainDb, deltaSolo);
  }

  setMasterDsp(cutoff: number, resonance: number, depth: number, drive: number, highpassHz?: number): void {
    this.studio.setMasterDsp(cutoff, resonance, depth, drive, highpassHz);
  }

  /** DSP-P1-OVS-001: Oversampling des Master-DSP-Saettigers (1 = aus, 2, 4). */
  setMasterDspOversampling(factor: number): void {
    this.studio.setMasterDspOversampling(factor);
  }

  /** FEAT-P3-002: optionale Modulations-Matrix (LFO → Master-Gain). */
  setMasterModMatrix(enabled: boolean, rate: number, depth: number): void {
    this.studio.setMasterModMatrix(enabled, rate, depth);
  }

  /** FEAT-P3-002: optionale HQ-Reverb (4-Leitungs-FDN) auf dem Master. */
  setMasterReverb(enabled: boolean, mix: number, decayS: number, damping: number, sizeScale?: number): void {
    this.studio.setMasterReverb(enabled, mix, decayS, damping, sizeScale);
  }

  /** TODO 2.1: Pult-Send je Kanal (post-fader) auf den FX-Send-Bus. */
  setChannelSend(channel: V2Channel, value: number): void {
    this.studio.setChannelSend(channel, value);
  }

  /** TODO 2.1: Makro 2 (skaliert nur die Pult-Sends). */
  setSendMacro(value: number): void {
    this.studio.setSendMacro(value);
  }

  /** TODO 2.1: effectMONK auf dem Send-Bus (Return in die Main-Summe). */
  /** TODO 3.5 Lücke 5: Spatial-Return (gleiche Rechnung wie Backend-Main). */
  setSpatialReturn(active: boolean, pan: unknown, width: unknown, sourceSends?: ArrayLike<unknown>): void {
    this.studio.setSpatialReturn(active, { pan, width }, sourceSends);
  }

  /** TODO 3.5 (a): dspMONK je Quelle (gleiche Stufe wie Backend-Main). */
  setSourceDsp(active: boolean, params: Record<string, unknown>, epoch: string): void {
    this.studio.setSourceDsp(active, params, epoch);
  }

  /** TODO 3.5 (b): Makro 1 auf der Summe (gleiche Rechnung wie Backend-Main). */
  setMasterMacroFilter(value: number): void {
    this.studio.setMasterMacroFilter(value);
  }

  /** TODO 3.5 (c): Pult-Master-Fader (Main-Pegel, gleiche Stufe wie Backend-Main). */
  setDeskMasterLevel(value: number): void {
    this.studio.setDeskMasterLevel(value);
  }

  setSendEffect(active: boolean, params: { wet?: number; feedback?: number; rate?: number; depth?: number; bits?: number; sampleReduction?: number; sourceSends?: ArrayLike<unknown> }): void {
    this.studio.setSendEffect(active, params, Array.isArray(params.sourceSends) ? params.sourceSends : undefined);
  }

  setMasterFx(wet: number, feedback: number, rate: number, depth: number): void {
    this.studio.setMasterFx(wet, feedback, rate, depth);
  }

  setMasterDynamics(enabled: boolean, threshold: number, ratio: number, makeup: number): void {
    this.studio.setMasterDynamics(enabled, threshold, ratio, makeup);
  }

  setMasterMastering(threshold: number, ratio: number, makeup: number, ceiling: number): void {
    this.studio.setMasterMastering(threshold, ratio, makeup, ceiling);
  }

  /** TODO 3.5: Backend-Main-Limiter (masterMONK `backendMain`) im Monitor nachbilden. */
  setMasterLimiter(pluginActive: boolean, parameters: unknown, makeupDb = 0): void {
    this.studio.setMasterLimiter(pluginActive, parameters, makeupDb);
  }

  /** Phase 4: Übernimmt einen MonitorRoutingPlan in den V2-Monitor-Graph. */
  applyMonitorRouting(plan: MonitorRoutingPlan): void {
    if (!plan) return;
    this.studio.applyMonitorPlan(plan);
  }

  /** TODO G7: privater DJ-Kopfhörerblock des letzten Renders (zweiter Worklet-Ausgang). */
  getHeadphoneOutput(): Float32Array[] | null {
    return this.studio.headphoneOutput;
  }

  /** Fertiger Main des letzten Renders, vor Vorhören, Klick und Hörpegel (dritter Worklet-Ausgang). */
  getMainOutput(): Float32Array[] | null {
    return this.studio.mainOutput;
  }

  /** Aktueller Monitor-Plan des V2-Graphs (für Sync/Diagnose). */
  getMonitorRouting(): MonitorRoutingPlan {
    return this.studio.monitorPlan;
  }

  /** Phase 4: Ausgabe-Layout (stereo/2.1/N.x) des V2-Output-Graphs setzen. */
  setOutputLayout(layoutId: string): void {
    this.outputLayoutId = layoutId || 'stereo';
    this.outputGraph.setLayout(this.outputLayoutId);
  }

  getOutputLayout(): string {
    return this.outputLayoutId;
  }

  /** Registriert eine Sample-Quelle für einen Kanal (Phase 3). */
  setSampleBuffer(channel: V2Channel, left: Float32Array, right?: Float32Array | null, sourceRate = 48000): void {
    if (!left) return;
    this.stopSample(channel);
    this.stopDecksOn(channel);
    const loaded: V2LoadedSample = {
      left,
      right: right ?? undefined,
      sourceRate: Math.max(8000, Math.min(192000, sourceRate)),
    };
    this.sampleBuffers.set(channel, loaded);
    // Playback-Zustand einmal je Kanal anlegen und danach nur mutieren.
    const state = this.samplePlayback.get(channel);
    if (state) {
      state.left = loaded.left;
      state.right = loaded.right;
      state.sourceRate = loaded.sourceRate;
      state.position = 0;
      state.loopStart = 0;
      state.loopEnd = 0;
      state.stretchMix = 0;
    } else {
      this.samplePlayback.set(channel, {
        ...loaded,
        playing: false,
        loop: false,
        rate: 1,
        position: 0,
        pendingStart: -1,
        pendingPosition: 0,
        pendingLoop: false,
        pendingRate: 1,
        loopStart: 0,
        loopEnd: 0,
        keyLock: false,
        stretchMix: 0,
        stretcher: new KeyLockStretcher(this.ctxSampleRate),
      });
    }
  }

  /** Entfernt die Sample-Quelle eines Kanals. */
  clearSampleBuffer(channel: V2Channel): void {
    this.stopSample(channel);
    this.stopDecksOn(channel);
    this.sampleBuffers.delete(channel);
  }

  /** Hat der Kanal eine Sample-Quelle? */
  hasSample(channel: V2Channel): boolean {
    return this.sampleBuffers.has(channel);
  }

  /**
   * Startet die Sample-Wiedergabe eines Kanals (retrigger-fähig).
   * Der Start erfolgt im nächsten Render-Block bei `options.startSample`
   * (sample-genau); eine bereits laufende Wiedergabe spielt bis dahin weiter.
   * Allokationsfrei: der Playback-Zustand des Kanals wird wiederverwendet.
   */
  triggerSample(channel: V2Channel, options?: V2SampleTriggerOptions): boolean {
    const state = this.samplePlayback.get(channel);
    if (!state || !this.sampleBuffers.has(channel)) return false;
    const offsetSec = Math.max(0, options?.offset ?? 0);
    const start = options?.startSample ?? 0;
    state.pendingStart = Number.isFinite(start) ? Math.max(0, Math.floor(start)) : 0;
    state.pendingPosition = Math.min(state.left.length - 1, Math.round(offsetSec * state.sourceRate));
    state.pendingLoop = Boolean(options?.loop);
    state.pendingRate = Math.max(0.25, Math.min(4, options?.rate ?? 1));
    this.applyLoopRegion(state, options?.loopStart, options?.loopEnd);
    return true;
  }

  /**
   * DJ-Deck: Rate einer (laufenden oder ausstehenden) Sample-Wiedergabe
   * ändern, ohne die Position zu verschieben. Greift ab dem nächsten Block.
   */
  setSampleRate(channel: V2Channel, rate: number): boolean {
    const state = this.samplePlayback.get(channel);
    if (!state || !Number.isFinite(rate)) return false;
    const r = Math.max(0.25, Math.min(4, rate));
    state.rate = r;
    state.pendingRate = r;
    return true;
  }

  /**
   * F2: Key Lock einer Deck-Stimme. Wirkt ab dem nächsten Block mit
   * 256-Sample-Überblendung; aus = bitgleich zum bisherigen Resampling.
   */
  setSampleKeyLock(channel: V2Channel, enabled: boolean): boolean {
    const state = this.samplePlayback.get(channel);
    if (!state) return false;
    state.keyLock = enabled === true;
    if (state.keyLock) this.ensureRubberBand(state);
    return true;
  }

  /**
   * F2: Rubber Band (WASM, im Port-Handler instanziiert) als Key-Lock-Stretcher
   * setzen; `null` = WSOLA-Rückfall. Decks und bestehende Key-Lock-Stimmen
   * werden hier, außerhalb des Render-Pfads, versorgt.
   */
  setKeyLockRubberBand(rb: RubberBandExports | null): void {
    this.keyLockRubberBand = this.ctxSampleRate > RUBBER_BAND_MAX_RATE ? null : rb;
    for (const state of this.samplePlayback.values()) {
      this.dropRubberBand(state);
      if (state.keyLock) this.ensureRubberBand(state);
    }
    for (const slot of this.deckVoices) {
      this.dropRubberBand(slot.state);
      // Für beide Decks gleich beim Laden anlegen (je 5–8 ms, Speicherwachstum):
      // beim ersten Key Lock unter laufender Musik wäre das ein Aussetzer.
      this.ensureRubberBand(slot.state);
    }
  }

  /** F2: aktive Rubber-Band-Latenz (Ausgabesamples, per Vorauslesen ausgeglichen) oder 0 bei WSOLA. */
  keyLockEngineLatency(): number {
    for (const state of this.samplePlayback.values()) if (state.rubberBand) return state.rubberBand.latency;
    for (const slot of this.deckVoices) if (slot.state.rubberBand) return slot.state.rubberBand.latency;
    return 0;
  }

  private ensureRubberBand(state: V2SamplePlaybackState): void {
    if (!this.keyLockRubberBand || state.rubberBand) return;
    try {
      state.rubberBand = new RubberBandKeyLock(this.keyLockRubberBand, this.ctxSampleRate);
      // Ein laufender Stretch wechselt mit der Überblendung sauber neu an.
      state.stretchMix = 0;
    } catch {
      state.rubberBand = null;
    }
  }

  private dropRubberBand(state: V2SamplePlaybackState): void {
    state.rubberBand?.dispose();
    state.rubberBand = null;
  }

  /**
   * DJ-Deck: Loop-Bereich (Sekunden) setzen bzw. mit `null` lösen. Eine
   * laufende Wiedergabe schleift sofort im Bereich bzw. läuft danach weiter.
   */
  setSampleLoop(channel: V2Channel, loop: { start: number; end: number } | null): boolean {
    const state = this.samplePlayback.get(channel);
    if (!state) return false;
    const on = loop !== null && Number.isFinite(loop.start) && Number.isFinite(loop.end) && loop.end > loop.start;
    state.loop = on;
    state.pendingLoop = on;
    if (on) this.applyLoopRegion(state, loop!.start, loop!.end);
    else { state.loopStart = 0; state.loopEnd = 0; }
    return true;
  }

  private applyLoopRegion(state: V2SamplePlaybackState, startSec?: number, endSec?: number): void {
    const len = state.left.length;
    if (startSec === undefined || endSec === undefined || !(endSec > startSec)) {
      state.loopStart = 0;
      state.loopEnd = 0;
      return;
    }
    const a = Math.max(0, Math.min(len, Math.round(startSec * state.sourceRate)));
    const b = Math.max(0, Math.min(len, Math.round(endSec * state.sourceRate)));
    state.loopStart = a;
    state.loopEnd = b > a ? b : 0;
  }

  private deckSlot(deck: number): V2DeckVoiceSlot | null {
    return deck === 0 || deck === 1 ? this.deckVoices[deck] : null;
  }

  private stopDecksOn(channel: V2Channel): void {
    const idx = V2_CHANNELS.indexOf(channel);
    for (let d = 0; d < this.deckVoices.length; d++) {
      const slot = this.deckVoices[d];
      if (slot.channelIdx === idx) { slot.state.playing = false; slot.state.pendingStart = -1; }
    }
  }

  /**
   * D1: startet die eigene Stimme eines Decks mit dem Sample, das gerade auf
   * `channel` liegt, und mischt sie in dessen Kanalzug. Unabhängig von der
   * Kanal-Sample-Stimme (`triggerSample`) und vom anderen Deck. Allokationsfrei.
   */
  triggerDeck(deck: number, channel: V2Channel, options?: V2SampleTriggerOptions): boolean {
    const slot = this.deckSlot(deck);
    const loaded = this.sampleBuffers.get(channel);
    const idx = V2_CHANNELS.indexOf(channel);
    if (!slot || !loaded || idx < 0 || loaded.left.length === 0) return false;
    const st = slot.state;
    if (st.left !== loaded.left || slot.channelIdx !== idx) {
      st.playing = false;
      st.stretchMix = 0;
    }
    slot.channelIdx = idx;
    st.left = loaded.left;
    st.right = loaded.right;
    st.sourceRate = loaded.sourceRate;
    const offsetSec = Math.max(0, options?.offset ?? 0);
    const start = options?.startSample ?? 0;
    st.pendingStart = Number.isFinite(start) ? Math.max(0, Math.floor(start)) : 0;
    st.pendingPosition = Math.min(st.left.length - 1, Math.round(offsetSec * st.sourceRate));
    st.pendingLoop = Boolean(options?.loop);
    st.pendingRate = Math.max(0.25, Math.min(4, options?.rate ?? 1));
    this.applyLoopRegion(st, options?.loopStart, options?.loopEnd);
    return true;
  }

  /** D1: Rate einer Deck-Stimme ohne Positionssprung. */
  setDeckRate(deck: number, rate: number): boolean {
    const slot = this.deckSlot(deck);
    if (!slot || !Number.isFinite(rate)) return false;
    const r = Math.max(0.25, Math.min(4, rate));
    slot.state.rate = r;
    slot.state.pendingRate = r;
    return true;
  }

  /** D1: Key Lock einer Deck-Stimme. */
  setDeckKeyLock(deck: number, enabled: boolean): boolean {
    const slot = this.deckSlot(deck);
    if (!slot) return false;
    slot.state.keyLock = enabled === true;
    if (slot.state.keyLock) this.ensureRubberBand(slot.state);
    return true;
  }

  /** D1: Loop-Bereich (s) einer Deck-Stimme setzen bzw. mit `null` lösen. */
  setDeckLoop(deck: number, loop: { start: number; end: number } | null): boolean {
    const slot = this.deckSlot(deck);
    if (!slot) return false;
    const st = slot.state;
    const on = loop !== null && Number.isFinite(loop.start) && Number.isFinite(loop.end) && loop.end > loop.start;
    st.loop = on;
    st.pendingLoop = on;
    if (on) this.applyLoopRegion(st, loop!.start, loop!.end);
    else { st.loopStart = 0; st.loopEnd = 0; }
    return true;
  }

  /** D1: stoppt eine Deck-Stimme. */
  stopDeck(deck: number): void {
    const slot = this.deckSlot(deck);
    if (slot) { slot.state.playing = false; slot.state.pendingStart = -1; }
  }

  /** D1: läuft (oder startet im nächsten Block) die Deck-Stimme? */
  isDeckPlaying(deck: number): boolean {
    const slot = this.deckSlot(deck);
    return slot !== null && (slot.state.playing || slot.state.pendingStart >= 0);
  }

  /**
   * Samples ab dem nächsten Block, bis die laufende Stimme eines Kanals (bzw. Decks) die Stelle
   * `position` (s) erreicht: so setzt ein Drop-Pad auf den Schlag des laufenden Titels ein.
   * `null` = läuft nicht oder ist schon vorbei.
   */
  samplesUntil(channel: V2Channel, position: number, deck?: number): number | null {
    const state = deck === undefined ? this.samplePlayback.get(channel) : this.deckSlot(deck)?.state;
    if (!state?.playing) return null;
    const wait = (position * state.sourceRate - state.position) / (state.rate * (state.sourceRate / this.ctxSampleRate));
    return wait >= 0 && Number.isFinite(wait) ? Math.round(wait) : null;
  }

  /** Stoppt die Sample-Wiedergabe eines Kanals. */
  stopSample(channel: V2Channel): void {
    const state = this.samplePlayback.get(channel);
    if (state) {
      state.playing = false;
      state.pendingStart = -1;
    }
  }

  /** Läuft (oder startet im nächsten Block) auf dem Kanal eine Sample-Wiedergabe? */
  isSamplePlaying(channel: V2Channel): boolean {
    const state = this.samplePlayback.get(channel);
    return state !== undefined && (state.playing || state.pendingStart >= 0);
  }

  /** Registriert eine Synth-/Step-Quelle für einen Kanal (Source-Registry). */
  setSynthSource(channel: V2Channel, config: V2SynthSourceConfig): void {
    if (config && Number.isFinite(config.freq) && config.freq > 0) {
      this.synthSources.set(channel, {
        freq: Math.max(20, Math.min(20000, config.freq)),
        voice: config.voice ?? ROLE_VOICE[channel] ?? 'lead',
        // FEAT-P3-002: optionale Quellen-Parameter (Phase-Distortion/E-Piano).
        ...(config.amount === undefined ? {} : { amount: config.amount }),
        ...(config.modIndex === undefined ? {} : { modIndex: config.modIndex }),
      });
    }
  }

  /** Liefert die registrierte Synth-Quelle (Rollen-Default statt 440-Hz-Sinus). */
  getSynthSource(channel: V2Channel): V2SynthSourceConfig {
    return this.synthSources.get(channel) ?? { freq: ROLE_FREQ[channel] ?? 440, voice: ROLE_VOICE[channel] ?? 'lead' };
  }

  /** AUDIO-P0-001: Stummschaltung eines Kanals im V2-Live-Pfad. */
  setChannelMuted(channel: V2Channel, muted: boolean): void {
    if (muted) {
      this.mutedChannels.add(channel);
      // RT-AUDIT-P0-001: klingende Stimmen des Kanals in 64 Samples ausblenden
      // (ab dem Anfang des nächsten Blocks), statt hart abzuschneiden.
      const idx = V2_CHANNELS.indexOf(channel);
      for (let v = 0; v < this.voices.length; v++) {
        const voice = this.voices[v];
        if (voice.active && voice.channelIdx === idx) this.requestFade(voice, 0);
      }
    } else {
      this.mutedChannels.delete(channel);
    }
  }

  /** AUDIO-P0-001: Ist der Kanal im V2-Live-Pfad stummgeschaltet? */
  isChannelMuted(channel: V2Channel): boolean {
    return this.mutedChannels.has(channel);
  }

  /**
   * AUDIO-P0-003: Manueller Synth-Trigger (Pads/Instruments) – startet im
   * nächsten Block eine Stimme, die über beliebig viele Blöcke ausklingt.
   */
  triggerSynth(channel: V2Channel, velocity = 1): void {
    this.scheduleSynth(channel, 0, velocity);
  }

  // RT-AUDIT-P0-006: itSynth instrument methods
  /** Configure the itSynth instrument (RT-AUDIT-P0-006). */
  itConfig(def: InstrumentPitchDef): void {
    this.itSynth.config(def);
  }

  /** Trigger a note on the itSynth instrument (RT-AUDIT-P0-006). */
  itNoteOn(note: number | string, velocity = 1): void {
    this.itSynth.noteOn(note, velocity);
  }

  /** Release a note on the itSynth instrument (RT-AUDIT-P0-006). */
  itNoteOff(note?: number | string, fast = false): void {
    this.itSynth.noteOff(note, fast);
  }

  /** Release all notes on the itSynth instrument (RT-AUDIT-P0-006). */
  itAllNotesOff(): void {
    this.itSynth.allNotesOff();
  }

  /** Automate a parameter on the itSynth instrument (RT-AUDIT-P0-006). */
  itAutomate(param: string, value: number, rampTimeSec = 0.02): void {
    this.itSynth.automate(param, value, rampTimeSec);
  }

  /** Render itSynth into an external mono buffer (RT-AUDIT-P0-006). */
  renderItSynth(output: Float32Array): void {
    this.itSynth.renderBlock(output);
  }

  /**
   * RT-AUDIT-P0-001: Plant einen Synth-/Step-Trigger für den nächsten
   * Render-Block bei `startSample` (sample-genau). Allokationsfrei (Ringpuffer
   * fester Kapazität; bei Überlauf wird der älteste ausstehende Trigger
   * verworfen). `freq` weggelassen → registrierte Quelle bzw. Rollen-Default.
   */
  scheduleSynth(channel: V2Channel, startSample: number, velocity = 1, freq = Number.NaN, output: V2Channel = channel): void {
    const idx = V2_CHANNELS.indexOf(channel), out = V2_CHANNELS.indexOf(output);
    if (idx < 0 || out < 0) return;
    if (this.pendingCount >= PENDING_TRIGGER_CAPACITY) {
      this.pendingHead = (this.pendingHead + 1) % PENDING_TRIGGER_CAPACITY;
      this.pendingCount--;
    }
    const slot = (this.pendingHead + this.pendingCount) % PENDING_TRIGGER_CAPACITY;
    this.pendingChannel[slot] = idx;
    this.pendingOutput[slot] = out;
    this.pendingStart[slot] = Number.isFinite(startSample) ? Math.max(0, Math.floor(startSample)) : 0;
    this.pendingVelocity[slot] = Number.isFinite(velocity) ? Math.max(0, Math.min(1, velocity)) : 1;
    this.pendingFreq[slot] = freq;
    this.pendingCount++;
  }

  /** Mehrstimmiger Einzelklang (Drum-Kit) auf einem Bus; bei vollem Pool weicht der älteste. Allokationsfrei. */
  triggerOneShot(channel: V2Channel, data: Float32Array, sourceRate: number, gain: number, startSample = 0): void {
    const idx = V2_CHANNELS.indexOf(channel);
    if (idx < 0 || this.mutedChannels.has(channel) || !(sourceRate > 0)) return;
    let slot = this.oneShots[0];
    for (let v = 0; v < this.oneShots.length; v++) {
      const s = this.oneShots[v];
      if (!s.data) { slot = s; break; }
      if (s.serial < slot.serial) slot = s;
    }
    slot.data = data;
    slot.sourceRate = sourceRate;
    slot.gain = Number.isFinite(gain) ? Math.max(0, Math.min(1.5, gain)) : 1;
    slot.channelIdx = idx;
    slot.position = 0;
    slot.wait = startSample > 0 ? Math.floor(startSample) : 0;
    slot.serial = ++this.oneShotSerial;
  }

  /** Hält die Einzelklänge eines Busses an (STOP, ■ am Kanal). */
  stopOneShots(channel: V2Channel): void {
    const idx = V2_CHANNELS.indexOf(channel);
    for (let v = 0; v < this.oneShots.length; v++) if (this.oneShots[v].channelIdx === idx) this.oneShots[v].data = null;
  }

  private oneShotSerial = 0;
  private readonly oneShots = Array.from({ length: 24 }, () => ({ data: null as Float32Array | null, sourceRate: 48000, gain: 1, channelIdx: 0, position: 0, wait: 0, serial: 0 }));

  /** Übergibt einen extern erzeugten Audio-Block (z. B. SFZ) für den nächsten Render. */
  setExternalSource(channel: V2Channel, block: Float32Array[]): void {
    if (!block || block.length === 0) return;
    const idx = V2_CHANNELS.indexOf(channel);
    if (idx >= 0) this.externalBlocks[idx] = block;
  }

  /**
   * Stereoquelle, die ihren Kanal mit allem teilt, was dort sonst klingt (Pads, Vorhören). Der Block
   * wird beschrieben und gilt nur für den nächsten Render.
   */
  setOverlaySource(channel: V2Channel, block: Float32Array[]): void {
    const idx = V2_CHANNELS.indexOf(channel);
    if (idx >= 0) this.overlayBlocks[idx] = block;
  }

  private readonly overlayBlocks: (Float32Array[] | null)[] = V2_CHANNELS.map(() => null);

  private mixOverlays(length: number): void {
    for (let c = 0; c < V2_CHANNELS.length; c++) {
      const overlay = this.overlayBlocks[c];
      if (!overlay) continue;
      this.overlayBlocks[c] = null;
      const channel = V2_CHANNELS[c];
      if (this.mutedChannels.has(channel)) continue;
      const current = this.channelUsed[c] ? this.studio.sources.get(channel)?.sourceBuffer : null;
      if (current && current.length > 0) {
        for (let k = 0; k < overlay.length; k++) {
          const from = current[k < current.length ? k : 0], to = overlay[k];
          for (let i = 0; i < length; i++) to[i] += from[i];
        }
      }
      this.studio.setSourceBuffer(channel, overlay);
      this.channelUsed[c] = true;
    }
  }

  /**
   * Rendert genau einen Audio-Block durch den V2-Graph.
   * `events` können sample-genaue Step-Bursts auf beliebigen Kanälen auslösen
   * (Phase 2). Liefert einen Stereo-Output (Float32Array[2]) – auch bei
   * inaktivem Testton (Stille), damit der Worklet-Output nie `null` ist.
   *
   * RT-AUDIT-P0-001: Events starten Stimmen im persistenten Voice-Pool; eine
   * Stimme klingt über beliebig viele Blöcke aus (Hüllkurve < −80 dB oder 2 s).
   * Der Stimmen-Pfad ist allokationsfrei (vorallokierte Puffer/Flags/Ring).
   */
  render(ctx: IProcessingContext, events?: readonly V2StepRenderEvent[]): Float32Array[] {
    const length = ctx.bufferSize;
    this.ensureSourceBlockSize(length);
    const channelCount = V2_CHANNELS.length;
    for (let c = 0; c < channelCount; c++) { this.channelUsed[c] = false; this.sampleOnChannel[c] = false; }

    // Phase 3 Rest: extern erzeugte Quellen (SFZ/Instrument) zuerst übernehmen.
    // AUDIO-2026-11-06-002: Mute-Parität gilt auch hier – vorher wurde der
    // externe Block VOR jeder Prüfung übernommen, ein stummgeschalteter Kanal
    // blieb mit SFZ/itSynth hörbar (Sample/Stimme dagegen still). Der Block ist
    // ein Ein-Quantum-Puffer und wird deshalb in jedem Fall konsumiert.
    for (let c = 0; c < channelCount; c++) {
      const block = this.externalBlocks[c];
      if (!block) continue;
      this.externalBlocks[c] = null;
      const channel = V2_CHANNELS[c];
      if (this.mutedChannels.has(channel)) continue;
      this.studio.setSourceBuffer(channel, block);
      this.channelUsed[c] = true;
    }

    // Phase 3: laufende Sample-Quellen rendern (Sample-Player als V2-Source).
    for (let c = 0; c < channelCount; c++) {
      if (this.channelUsed[c]) continue;
      const channel = V2_CHANNELS[c];
      // AUDIO-P0-001: stummgeschaltete Kanäle liefern Stille (Mute-Parität).
      if (this.mutedChannels.has(channel)) continue;
      const state = this.samplePlayback.get(channel);
      if (!state || (!state.playing && state.pendingStart < 0)) continue;
      const block = this.renderSampleBlock(state, this.sampleOutL[c], this.sampleOutR[c], this.sampleBlockMono[c], this.sampleBlockStereo[c], length, ctx.sampleRate);
      this.studio.setSourceBuffer(channel, block);
      this.channelUsed[c] = true;
      this.sampleOnChannel[c] = true;
      this.sampleStereo[c] = state.right !== undefined;
    }

    // D1: Deck-Stimmen in den Kanalzug ihres Kanals mischen (vor Filter/Gain/
    // Pan). Eigene Puffer je Deck; die Kanal-Sample-Stimme bleibt unberührt.
    for (let d = 0; d < this.deckVoices.length; d++) {
      const slot = this.deckVoices[d];
      const c = slot.channelIdx;
      const st = slot.state;
      if (c < 0 || (!st.playing && st.pendingStart < 0)) continue;
      this.renderSampleBlock(st, slot.outL, st.right ? slot.outR : null, slot.mono, slot.stereo, length, ctx.sampleRate);
      const channel = V2_CHANNELS[c];
      if (this.mutedChannels.has(channel)) continue;
      // Externer Block (SFZ/Instrument) belegt den Kanal: wie die Kanal-Stimme
      // verdrängt (fremde Puffer werden nicht verändert).
      if (this.channelUsed[c] && !this.sampleOnChannel[c]) continue;
      const L = this.sampleOutL[c];
      const R = this.sampleOutR[c];
      if (!this.sampleOnChannel[c]) {
        L.fill(0, 0, length);
        this.sampleOnChannel[c] = true;
        this.sampleStereo[c] = false;
        this.channelUsed[c] = true;
      }
      const deckStereo = st.right !== undefined;
      if (deckStereo && !this.sampleStereo[c]) {
        for (let i = 0; i < length; i++) R[i] = L[i];
        this.sampleStereo[c] = true;
      }
      const dL = slot.outL;
      const dR = deckStereo ? slot.outR : slot.outL;
      for (let i = 0; i < length; i++) L[i] += dL[i];
      if (this.sampleStereo[c]) for (let i = 0; i < length; i++) R[i] += dR[i];
      this.studio.setSourceBuffer(channel, this.sampleStereo[c] ? this.sampleBlockStereo[c] : this.sampleBlockMono[c]);
    }

    // RT-AUDIT-P0-001: neue Stimmen starten (Events + ausstehende Trigger).
    if (events) {
      for (let e = 0; e < events.length; e++) {
        const event = events[e];
        if (!event || event.startSample < 0 || event.startSample >= length) continue;
        const idx = V2_CHANNELS.indexOf(event.track);
        if (idx < 0) continue;
        this.startVoice(idx, event.startSample, event.velocity, event.freq, ctx.sampleRate);
      }
    }
    while (this.pendingCount > 0) {
      const slot = this.pendingHead;
      const start = this.pendingStart[slot];
      this.startVoice(
        this.pendingChannel[slot],
        start < length ? start : length - 1,
        this.pendingVelocity[slot],
        this.pendingFreq[slot],
        ctx.sampleRate,
        this.pendingOutput[slot],
      );
      this.pendingHead = (this.pendingHead + 1) % PENDING_TRIGGER_CAPACITY;
      this.pendingCount--;
    }
    this.pendingHead = 0;

    // Stimmen in die vorallokierten Kanal-Puffer mischen.
    for (let c = 0; c < channelCount; c++) this.voiceOnChannel[c] = false;
    for (let v = 0; v < this.voices.length; v++) {
      const voice = this.voices[v];
      if (!voice.active) continue;
      const c = voice.channelIdx;
      const buffer = this.voiceBuffers[c];
      if (!this.voiceOnChannel[c]) {
        buffer.fill(0);
        this.voiceOnChannel[c] = true;
      }
      this.renderVoice(voice, buffer, length, ctx.sampleRate);
    }
    // Drum-Kit-Klänge in denselben Stimmen-Puffer des Busses.
    for (let v = 0; v < this.oneShots.length; v++) {
      const shot = this.oneShots[v];
      const data = shot.data;
      if (!data) continue;
      if (shot.wait >= length) { shot.wait -= length; continue; }
      const c = shot.channelIdx;
      const buffer = this.voiceBuffers[c];
      if (!this.voiceOnChannel[c]) {
        buffer.fill(0);
        this.voiceOnChannel[c] = true;
      }
      const step = shot.sourceRate / ctx.sampleRate;
      let pos = shot.position;
      const from = shot.wait;
      shot.wait = 0;
      for (let i = from; i < length; i++) {
        const k = Math.floor(pos);
        if (k >= data.length) break;
        const a = data[k], b = k + 1 < data.length ? data[k + 1] : 0;
        buffer[i] += (a + (b - a) * (pos - k)) * shot.gain;
        pos += step;
      }
      shot.position = pos;
      if (pos >= data.length) shot.data = null;
    }
    for (let c = 0; c < channelCount; c++) {
      if (!this.voiceOnChannel[c]) continue;
      const channel = V2_CHANNELS[c];
      const voiceBuffer = this.voiceBuffers[c];
      if (!this.channelUsed[c]) {
        this.studio.setSourceBuffer(channel, this.voiceBlocks[c]);
        this.channelUsed[c] = true;
        continue;
      }
      // Kanal ist schon durch Sample/External belegt: Stimmen dazumischen
      // (vorher ersetzte ein Step-Burst die Sample-/External-Quelle).
      const current = this.studio.sources.get(channel)?.sourceBuffer;
      if (current && (current === this.sampleBlockMono[c] || current === this.sampleBlockStereo[c])) {
        // Eigene Sample-Puffer: in-place addieren (alle Kanäle des Blocks).
        for (let k = 0; k < current.length; k++) {
          const target = current[k];
          for (let i = 0; i < length; i++) target[i] += voiceBuffer[i];
        }
      } else {
        // Fremder External-Block (z. B. SFZ-Scratch, mono): in den eigenen
        // Stimmen-Puffer addieren, fremde Puffer bleiben unverändert.
        const ext = current ? current[0] : undefined;
        if (ext) {
          const n = Math.min(length, ext.length);
          for (let i = 0; i < n; i++) voiceBuffer[i] += ext[i];
        }
        this.studio.setSourceBuffer(channel, this.voiceBlocks[c]);
      }
    }

    this.mixOverlays(length);

    if (!this.channelUsed[0] && this.testToneActive) {
      this.renderToneBlock(length, ctx.sampleRate);
      this.studio.setSourceBuffer('channel1', this.toneBlock);
      this.channelUsed[0] = true;
    }

    /// Alle Kanäle ohne Quelle in diesem Block auf Stille setzen. Klingende
        // Stimmen zählen als Quelle (Voice-Pool) – ein Step reißt daher nicht mehr
        // nach einem Block ab (RT-AUDIT-P0-001), abgeklungene Stimmen sind frei.
        for (let c = 0; c < channelCount; c++) {
          if (this.channelUsed[c]) continue;
          this.studio.setSourceBuffer(V2_CHANNELS[c], this.silenceBlock);
        }
        // TODO K1: Watchdog je Quelle. Ausgelöst (NaN/Inf, Dauer-Clipping) →
        // transparenter Bypass dieser Quelle (Stille), bis der Nutzer zurücksetzt.
        for (let c = 0; c < channelCount; c++) {
          if (!this.channelUsed[c]) continue;
          const channel = V2_CHANNELS[c];
          const src = this.studio.sources.get(channel)?.sourceBuffer;
          if (this.watchdog.check(c, src, length)) {
            this.studio.setSourceBuffer(channel, this.silenceBlock);
          }
        }

        // Phase 4: Der Live-Output ist der lokale Monitor-Ausgang (MAIN/Cue/Monitor).
        const rendered = this.studio.renderMonitor(ctx);
        // TODO 2.6 I1: Metronom nur in den lokalen Monitor-Ausgang (nach dem
        // Monitor-Mischer); Main-Bus und Backend-Main-Abgriff bleiben unberührt.
        if (rendered) this.metronome.mixInto(rendered[0], rendered[1], length);
        this.spatialSourceFrame=this.spatialSourceBus?.renderFromProcessedGraph(this.studio,length)??null;
        const stereo = rendered ?? this.silentStereo;
        // Phase 4: Ausgangs-Graph für 2.1-/Mehrkanal-Layouts (Stereo bleibt Stereo).
        this.outputGraph.setInputStereo(stereo[0], stereo[1] ?? stereo[0]);
        const output = this.outputGraph.render(ctx) ?? stereo;
        // Store rendered channels for metering (RT-AUDIT-P0-005)
        if (this._lastLeftChannel.length !== stereo[0].length) {
          // AUDIO-P0-003: Pool-Buffer wiederverwenden statt neu allokieren
          const leftBuf = this.getRenderPool(stereo[0].length);
          const rightBuf = stereo[1] ? this.getRenderPool(stereo[1].length) : leftBuf;
          leftBuf.fill(0);
          rightBuf.fill(0);
          this._lastLeftChannel = leftBuf;
          this._lastRightChannel = rightBuf;
        }
        this._lastLeftChannel.set(stereo[0]);
        this._lastRightChannel.set(stereo[1]);
    this.currentTime += ctx.quantum;
    this.lastBlockSize = length;

    return output;
  }

  /** Setzt Engine und V2-Graph in den Ausgangszustand. */
  reset(): void {
    this.studio.reset();
    this.metronome.resetBar();
    this.outputGraph.reset();
    this.outputLayoutId = 'stereo';
    this.outputGraph.setLayout('stereo');
    this.testToneActive = false;
    this.freq = DEFAULT_TEST_FREQ;
    this.amplitude = DEFAULT_TEST_AMPLITUDE;
    this.phase = 0;
    this.currentTime = 0;
    for (const st of this.samplePlayback.values()) this.dropRubberBand(st);
    this.samplePlayback.clear();
    this.sampleBuffers.clear();
    this.synthSources.clear();
    this.mutedChannels.clear();
    // RT-AUDIT-P0-001: Voice-Pool + ausstehende Trigger leeren.
    for (let v = 0; v < this.voices.length; v++) {
      this.voices[v].active = false;
      this.voices[v].fadeLeft = 0;
      this.voices[v].fadeStart = -1;
    }
    this.voiceSerial = 0;
    this.pendingHead = 0;
    this.pendingCount = 0;
    for (let c = 0; c < this.externalBlocks.length; c++) this.externalBlocks[c] = null;
  }

  /**
   * Rendert den nächsten Block einer Sample-Quelle in die vorallokierten
   * Kanal-Puffer. Ein ausstehender (Re-)Start greift sample-genau bei
   * `pendingStart`; davor spielt eine laufende Wiedergabe weiter, sonst Stille.
   */
  private renderSampleBlock(
    state: V2SamplePlaybackState,
    outLBuf: Float32Array,
    outRBuf: Float32Array | null,
    blockMono: Float32Array[],
    blockStereo: Float32Array[],
    length: number,
    ctxSampleRate: number,
  ): Float32Array[] {
    const outL = outLBuf;
    const outR = state.right ? outRBuf : null;
    // Ein Start jenseits dieses Blocks wartet und zählt am Blockende herunter.
    const pendingStart = state.pendingStart < length ? state.pendingStart : -1;
    let advance = state.rate * (state.sourceRate / ctxSampleRate);
    const left = state.left;
    const lenL = left.length;
    const right = state.right;
    const lenR = right ? right.length : 0;
    // RT-AUDIT-P1-009: Nur bei echter Ratenumsetzung (advance != 1) interpolieren;
    // bei advance == 1 ist die direkte Kopie bit-genau und schneller.
    let interpolate = Math.abs(advance - 1) > 1e-9;
    // F2: Key Lock – Quelle nur abtastratenumgesetzt lesen, Tempo per WSOLA.
    const pitchAdvance = state.sourceRate / ctxSampleRate;
    const stretcher = state.stretcher;
    const rubberBand = state.rubberBand ?? null;
    let stretchTarget = state.keyLock && Math.abs(state.rate - 1) > 1e-6;
    const xfStep = 1 / KEY_LOCK_XFADE_SAMPLES;

    for (let i = 0; i < length; i++) {
      if (i === pendingStart) {
        state.playing = true;
        state.position = state.pendingPosition;
        state.loop = state.pendingLoop;
        state.rate = state.pendingRate;
        state.pendingStart = -1;
        advance = state.rate * (state.sourceRate / ctxSampleRate);
        interpolate = Math.abs(advance - 1) > 1e-9;
        // Neustart/Sprung: Stretcher frisch an der neuen Position, ohne Überblendung
        // (der Normalpfad springt hier ebenfalls).
        stretchTarget = state.keyLock && Math.abs(state.rate - 1) > 1e-6;
        state.stretchMix = stretchTarget ? 1 : 0;
        if (stretchTarget) {
          if (rubberBand) rubberBand.reset(state, state.position, pitchAdvance, state.rate);
          else stretcher.reset(state.position, pitchAdvance);
        }
      }
      if (!state.playing || lenL === 0) {
        outL[i] = 0;
        if (outR) outR[i] = 0;
        continue;
      }
      // DJ-Deck-Loop-Bereich: sample-genau zurück an den Anfang des Bereichs.
      if (state.loop && state.loopEnd > state.loopStart && state.position >= state.loopEnd) {
        state.position = state.loopStart + ((state.position - state.loopStart) % (state.loopEnd - state.loopStart));
      }
      let idx = Math.floor(state.position);
      if (idx >= lenL) {
        if (!state.loop) {
          state.playing = false;
          outL[i] = 0;
          if (outR) outR[i] = 0;
          continue;
        }
        state.position %= lenL;
        idx = Math.floor(state.position);
      }
      // RT-AUDIT-P0-002: explizite Grenzprüfung statt `?? 0` (der
      // Nullish-Rückfall boxt Doubles pro Sample); idx < left.length ist oben
      // geprüft, idx < 0 nur bei leerem Sample (dann Stille wie bisher).
      if (idx < 0) {
        outL[i] = 0;
        if (outR) outR[i] = 0;
        state.position += advance;
        continue;
      }
      // D1: Loop-Bereich als Wickelgrenze der Hermite-Nachbarn.
      const region = state.loopEnd > state.loopStart;
      const lo = region ? state.loopStart : 0;
      const hiL = region ? Math.min(state.loopEnd, lenL) : lenL;
      const hiR = region ? Math.min(state.loopEnd, lenR) : lenR;
      if (stretchTarget || state.stretchMix > 0) {
        // F2: Überblendung normal ↔ Key Lock; Start der Überblendung setzt den Stretcher.
        if (stretchTarget && state.stretchMix === 0) {
          if (rubberBand) rubberBand.reset(state, state.position, pitchAdvance, state.rate);
          else stretcher.reset(state.position, pitchAdvance);
        }
        state.stretchMix = stretchTarget ? Math.min(1, state.stretchMix + xfStep) : Math.max(0, state.stretchMix - xfStep);
        let sL: number;
        let sR: number;
        if (rubberBand) {
          rubberBand.tick(state, state.position, advance, pitchAdvance);
          sL = rubberBand.outLValue;
          sR = rubberBand.outRValue;
        } else {
          stretcher.tick(state, state.position, advance, pitchAdvance);
          sL = stretcher.outL;
          sR = stretcher.outR;
        }
        const m = state.stretchMix;
        if (m >= 1) {
          outL[i] = sL;
          if (outR) outR[i] = sR;
        } else {
          const t = state.position - idx;
          const l = interpolate ? hermite4(left, idx, t, state.loop, lenL, lo, hiL) : left[idx];
          const r = outR ? (interpolate ? (lenR > 0 ? hermite4(right!, idx, t, state.loop, lenR, lo, hiR) : l) : (right !== undefined && idx < lenR ? right[idx] : l)) : l;
          outL[i] = l + (sL - l) * m;
          if (outR) outR[i] = r + (sR - r) * m;
        }
      } else if (interpolate) {
        // RT-AUDIT-P1-009: 4-Punkt-Hermite (Catmull-Rom-nah) statt Nearest-Neighbor
        // – Nearest erzeugt bei 44,1→48 kHz hörbares Aliasing (SINAD ~14 dB).
        const t = state.position - idx;
        const l = hermite4(left, idx, t, state.loop, lenL, lo, hiL);
        outL[i] = l;
        if (outR) outR[i] = lenR > 0 ? hermite4(right!, idx, t, state.loop, lenR, lo, hiR) : l;
      } else {
        const l = left[idx];
        outL[i] = l;
        if (outR) outR[i] = right !== undefined && idx < lenR ? right[idx] : l;
      }
      state.position += advance;
    }

    if (state.pendingStart >= length) state.pendingStart -= length;
    if (state.playing && !state.loop && state.position >= lenL) state.playing = false;
    return outR ? blockStereo : blockMono;
  }

  /** Fordert die 64-Sample-Ausblendung einer Stimme ab Sample `at` des aktuellen Blocks an. */
  private requestFade(voice: V2Voice, at: number): void {
    if (voice.fadeLeft > 0) return; // blendet bereits aus
    if (voice.fadeStart < 0 || at < voice.fadeStart) voice.fadeStart = at;
  }

  /**
   * RT-AUDIT-P0-001: Startet eine Stimme im Pool. Allokationsfrei: freier Slot,
   * sonst wird die älteste Stimme übernommen (Voice-Stealing). Monophone Rollen
   * (kick, bass) blenden die vorherige Stimme desselben Kanals ab `startSample`
   * in 64 Samples aus; alle anderen Rollen sind polyphon.
   */
  private startVoice(channelIdx: number, startSample: number, velocity: number, eventFreq: number, sampleRate: number, outputIdx = channelIdx): void {
    const channel = V2_CHANNELS[channelIdx];
    // AUDIO-P0-001: Mute – stummgeschaltete Kanäle starten keine Stimmen.
    if (this.mutedChannels.has(channel)) return;
    const source = this.synthSources.get(channel);
    const kind = voiceKindOf(source ? source.voice : (ROLE_VOICE[channel] ?? 'lead'));
    const amount = source ? source.amount : undefined;
    const modIndex = source ? source.modIndex : undefined;
    const sourceFreq = source ? source.freq : (ROLE_FREQ[channel] ?? 440);
    const rawFreq = Number.isFinite(eventFreq) ? eventFreq : sourceFreq;

    if (kind === VOICE_KICK || kind === VOICE_BASS) {
      for (let v = 0; v < this.voices.length; v++) {
        const other = this.voices[v];
        if (other.active && other.roleIdx === channelIdx) this.requestFade(other, startSample);
      }
    }

    // Freien Slot suchen, sonst die älteste Stimme übernehmen (Voice-Stealing).
    let voice: V2Voice | null = null;
    let oldest: V2Voice = this.voices[0];
    for (let v = 0; v < this.voices.length; v++) {
      const candidate = this.voices[v];
      if (!candidate.active) {
        voice = candidate;
        break;
      }
      if (candidate.serial < oldest.serial) oldest = candidate;
    }
    if (!voice) voice = oldest;

    // Klangparameter exakt wie im früheren renderStepBurst.
    const freq = Number.isFinite(rawFreq) && rawFreq > 0 ? Math.max(20, Math.min(20000, rawFreq)) : ROLE_FREQ[channel] ?? 440;
    voice.active = true;
    voice.channelIdx = outputIdx;
    voice.roleIdx = channelIdx;
    voice.kind = kind;
    voice.serial = ++this.voiceSerial;
    voice.freq = freq;
    voice.amp = Math.max(0, Math.min(1, velocity)) * 0.8;
    voice.decay = kind === VOICE_KICK ? 14 : kind === VOICE_BASS ? 9 : kind === VOICE_CLAP ? 22 : 18;
    voice.baseFreq = kind === VOICE_KICK ? Math.min(freq, 120) : kind === VOICE_BASS ? Math.min(freq, 160) : freq;
    voice.phaseAmount = Number.isFinite(amount) ? Math.max(0, Math.min(1, amount as number)) : 0.6;
    voice.phase = 0;
    voice.elapsed = 0;
    voice.noiseState = 1;
    voice.noiseHp = 0;
    voice.bassFilter = 0;
    voice.startOffset = Math.max(0, startSample);
    voice.fadeStart = -1;
    voice.fadeLeft = 0;
    if (kind === VOICE_EPIANO) {
      // FEAT-P3-002: FM-E-Piano sample-weise (dieselbe Formel wie
      // renderElectricPiano via electricPianoSample, aber ohne Puffer – keine
      // Allokation pro Anschlag oder Block).
      const opts = this.pianoOptions;
      opts.sampleRate = Math.max(8000, sampleRate);
      opts.modIndex = Number.isFinite(modIndex) ? Math.max(0, Math.min(12, modIndex as number)) : 2.4;
      opts.gain = 1;
      configureElectricPiano(voice.piano, voice.baseFreq, opts);
    }
  }

  /**
   * RT-AUDIT-P0-001: Rendert eine Stimme des Pools additiv in den Kanal-Puffer
   * und setzt sie über Blockgrenzen hinweg fort. Die Klangformeln sind die des
   * früheren `renderStepBurst` (AUDIO-P0-001/FEAT-P3-002) – identischer Klang,
   * nur nicht mehr nach einem Block abgeschnitten.
   */
  private renderVoice(voice: V2Voice, out: Float32Array, length: number, sampleRate: number): void {
    const sr = Math.max(8000, sampleRate);
    const maxSamples = Math.floor(VOICE_MAX_DURATION_S * sr);
    const fadeAtMax = maxSamples - V2_VOICE_FADE_SAMPLES;
    const amp = voice.amp;
    const decay = voice.decay;
    const kind = voice.kind;
    let phase = voice.phase;
    let noiseState = voice.noiseState;
    let noiseHp = voice.noiseHp;
    let bassFilter = voice.bassFilter;
    let n = voice.elapsed;
    let ended = false;

    for (let i = voice.startOffset; i < length; i++) {
      const t = n / sr;
      const env = Math.exp(-t * decay);
      let s = 0;
      switch (kind) {
        case VOICE_KICK: {
          // Sinus mit schnellem Frequenz-Sweep (150 Hz → 40 Hz) + Klick.
          const f = 40 + 110 * Math.exp(-t * 40);
          phase += f / sr;
          s = Math.sin(2 * Math.PI * phase) * env;
          if (t < 0.004) {
            noiseState = (noiseState * 1664525 + 1013904223) >>> 0;
            s += ((noiseState / 4294967296) * 2 - 1) * 0.4 * (1 - t / 0.004);
          }
          break;
        }
        case VOICE_HAT: {
          // Hochpass-gefiltertes Rauschen (Differenzfilter).
          noiseState = (noiseState * 1664525 + 1013904223) >>> 0;
          const nz = ((noiseState / 4294967296) * 2 - 1) * 0.6;
          s = (nz - noiseHp) * env;
          noiseHp = nz;
          break;
        }
        case VOICE_CLAP: {
          // Mehrfach-Burst-Rauschen (3 schnelle Impulse).
          const burst = t < 0.012 ? 1 : t < 0.02 ? 0.7 : t < 0.03 ? 0.5 : 0;
          noiseState = (noiseState * 1664525 + 1013904223) >>> 0;
          s = ((noiseState / 4294967296) * 2 - 1) * burst * env;
          // Nach dem letzten Impuls ist die Stimme exakt still → freigeben.
          if (t >= 0.03) ended = true;
          break;
        }
        case VOICE_BASS: {
          // Sägezahn mit One-Pole-Lowpass (V1-MonoSynth-Charakter), Filter je Stimme.
          phase += voice.baseFreq / sr;
          if (phase >= 1) phase -= 1;
          const saw = (phase * 2 - 1) * env;
          s = bassFilter + 0.25 * (saw - bassFilter);
          bassFilter = s;
          break;
        }
        case VOICE_PHASE: {
          // Casio-CZ-Phasenverzerrung: nichtlineare Phase erzeugt harte Kanten.
          phase += voice.freq / sr;
          if (phase >= 1) phase -= 1;
          s = phaseDistortionSample(phase, voice.phaseAmount, 'saw', 0.9) * env;
          break;
        }
        case VOICE_EPIANO: {
          // FM-Stimme mit eigener Hüllkurve (kein zusätzliches env nötig).
          s = electricPianoSample(voice.piano, n);
          break;
        }
        default: {
          // Lead: Sinus-Burst mit Rollen-Frequenz.
          phase += voice.freq / sr;
          s = Math.sin(2 * Math.PI * phase) * env;
          break;
        }
      }
      let value = Number.isFinite(s) ? Math.max(-1, Math.min(1, s * amp)) : 0;

      // Ausblendung (Mono-Retrigger, Mute, Maximaldauer): 64 Samples linear.
      if (voice.fadeLeft === 0 && ((voice.fadeStart >= 0 && i >= voice.fadeStart) || n >= fadeAtMax)) {
        voice.fadeLeft = V2_VOICE_FADE_SAMPLES;
      }
      if (voice.fadeLeft > 0) {
        voice.fadeLeft--;
        value *= voice.fadeLeft / V2_VOICE_FADE_SAMPLES;
        if (voice.fadeLeft === 0) ended = true;
      }
      out[i] += value;
      n++;

      // Ende: Hüllkurve unter −80 dB (E-Piano: Amplitudenabfall seiner FM-Hüllkurve).
      const level = kind === VOICE_EPIANO
        ? Math.exp(-t / voice.piano.ampDecayS) * voice.piano.gain * amp
        : env * amp;
      if (level < VOICE_SILENCE_THRESHOLD || n >= maxSamples) ended = true;
      if (ended) break;
    }

    voice.phase = phase;
    voice.noiseState = noiseState;
    voice.noiseHp = noiseHp;
    voice.bassFilter = bassFilter;
    voice.elapsed = n;
    voice.startOffset = 0;
    voice.fadeStart = -1;
    if (ended) {
      voice.active = false;
      voice.fadeLeft = 0;
    }
  }

  /** Rendert den Testton in den vorallokierten `toneBuffer` (RT-AUDIT-P0-002). */
  private renderToneBlock(length: number, sampleRate: number): Float32Array {
    const buffer = this.toneBuffer;
    const dt = this.freq / sampleRate;
    for (let i = 0; i < length; i++) {
      buffer[i] = Math.sin(2 * Math.PI * this.phase) * this.amplitude;
      this.phase = (this.phase + dt) % 1;
    }
    return buffer;
  }

  /** Hält alle V2-Source-Buffer auf der aktuellen Blockgröße (Robustheit). */
  private ensureSourceBlockSize(length: number): void {
    if (this.silenceBuffer.length !== length) {
      // AUDIO-P0-003: Pool-Buffer wiederverwenden statt neu allokieren
      const silenceBuf = this.getRenderPool(length);
      silenceBuf.fill(0);
      this.silenceBuffer = silenceBuf;
      this.silenceBlock = [this.silenceBuffer];
      // RT-AUDIT-P0-002: Testton-/Stille-Puffer nur bei geänderter Blockgröße neu.
      const toneBuf = this.getRenderPool(length);
      toneBuf.fill(0);
      this.toneBuffer = toneBuf;
      this.toneBlock = [this.toneBuffer];
      this.silentStereo = [this.getRenderPool(length), this.getRenderPool(length)];
    }
    // RT-AUDIT-P0-001: Stimmen-/Sample-Puffer nur bei geänderter Blockgröße neu anlegen.
    if (this.voiceBuffers.length === 0 || this.voiceBuffers[0].length !== length) {
      this.allocateChannelBuffers(length);
    }
    if (this.lastBlockSize === length) return;
    for (const channel of V2_CHANNELS) {
      const source = this.studio.sources.get(channel);
      if (!source) continue;
      const current = source.sourceBuffer;
      if (!current || current[0]?.length !== length || current.length !== SILENCE_CHANNEL_COUNT) {
        this.studio.setSourceBuffer(channel, this.silenceBlock);
      }
    }
    this.lastBlockSize = length;
  }

  /** Legt die Kanal-Puffer (Stimmen-Mix, Sample-Ausgabe) für eine Blockgröße an. */
  private allocateChannelBuffers(length: number): void {
    const size = Math.max(1, length);
    // AUDIO-P0-003: Pool-Buffer wiederverwenden
    this.voiceBuffers = [];
    this.voiceBlocks = [];
    this.sampleOutL = [];
    this.sampleOutR = [];
    this.sampleBlockMono = [];
    this.sampleBlockStereo = [];
    for (let c = 0; c < V2_CHANNELS.length; c++) {
      const voiceBuffer = this.getRenderPool(size);
      voiceBuffer.fill(0);
      this.voiceBuffers.push(voiceBuffer);
      this.voiceBlocks.push([voiceBuffer]);
      const left = this.getRenderPool(size);
      const right = this.getRenderPool(size);
      this.sampleOutL.push(left);
      this.sampleOutR.push(right);
      this.sampleBlockMono.push([left]);
      this.sampleBlockStereo.push([left, right]);
    }
    for (let d = 0; d < this.deckVoices.length; d++) {
      const slot = this.deckVoices[d];
      if (slot.outL.length >= size) continue;
      slot.outL = new Float32Array(size);
      slot.outR = new Float32Array(size);
      slot.mono = [slot.outL];
      slot.stereo = [slot.outL, slot.outR];
    }
  }
}
