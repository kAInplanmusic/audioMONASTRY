/**
 * dropMONK – Audio-Engine-Verdrahtung (App-Schicht)
 * =================================================
 * Baut den DropAudioAdapter aus der audioEngine und speist die ClockBridge
 * aus dem Step-Listener. Der Core (src/core/drop) bleibt dadurch frei von
 * Engine-/Plattform-Abhängigkeiten (Interface-Boundary-Regel 1.1).
 */

import { audioEngine } from './audioEngine';
import type { TrackType } from '../types';
import {
  setDropAudioAdapter,
  clockBridge,
  createFrameBuffer,
  readAnalyserFrame,
  DEFAULT_SAMPLE_RATE,
} from '../core/drop';
import type { DropAudioAdapter, DropMixerChannelSnapshot, SpectrumFrame } from '../core/drop';
import { readProjectTimeSignature } from '../core/session/projectTimeSignature';

/** dropMONK adressiert die 8 Mixer-Kanäle der Engine. */
const CHANNELS: TrackType[] = [
  'channel1', 'channel2', 'channel3', 'channel4',
  'channel5', 'channel6', 'channel7', 'channel8',
];

const isChannel = (id: string): id is TrackType => (CHANNELS as string[]).includes(id);

const clamp = (v: number, min: number, max: number): number =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : min;

/** Level vor dem Mute, damit Unmute den Fader zurückholt. */
const preMuteLevels = new Map<string, number>();
const mutedChannels = new Set<string>();

/**
 * Parameter-Writes auf die realen Engine-Automationen abbilden.
 * `value` ist auf den Spec-Bereich skaliert (meist 0..1).
 */
function writePluginParameter(pluginId: string, parameterId: string, value: number): void {
  const v = clamp(value, -1, 1);

  switch (`${pluginId}:${parameterId}`) {
    case 'synthesizer:cutoff':
      audioEngine.automateItSynthParam('cutoff', v);
      audioEngine.setDspParam({ filterCutoff: v });
      return;
    case 'synthesizer:resonance':
      audioEngine.automateItSynthParam('resonance', v);
      return;
    case 'effect:mix':
      audioEngine.automateEffect('wet', clamp(v, 0, 1));
      return;
    case 'effect:size':
      audioEngine.automateEffect('depth', clamp(v, 0, 1));
      return;
    case 'effect:feedback':
      audioEngine.automateEffect('feedback', clamp(v, 0, 1));
      return;
    case 'effect:cutoff':
      audioEngine.automateDsp('depth', clamp(v, 0, 1));
      return;
    case 'drum:drive':
      audioEngine.automateDsp('drive', clamp(v, 0, 1));
      return;
    case 'drum:density':
      // Dichte wirkt als Pegel der Percussion-Kanäle (kein Pattern-Rewrite im Drop).
      audioEngine.setChannelGain('channel2', clamp(v, 0, 1));
      return;
    case 'drum:cymbal_level':
      audioEngine.setChannelGain('channel2', clamp(v, 0, 1));
      return;
    case 'drum:pan':
      audioEngine.setChannelPan('channel1', clamp(v, -1, 1));
      return;
    case 'mixer:bass_gain':
      audioEngine.setChannelGain('channel7', clamp(v, 0, 1));
      return;
    case 'mastering:makeup':
      audioEngine.automateMastering('makeup', clamp(v, 0, 1));
      return;
    case 'dsp:drive':
      audioEngine.automateDsp('drive', clamp(v, 0, 1));
      return;
    case 'dsp:resonance':
      audioEngine.automateDsp('resonance', clamp(v, 0, 1));
      return;
    case 'dsp:depth':
      audioEngine.automateDsp('depth', clamp(v, 0, 1));
      return;
    default:
      // Unbekannte Parameter werden bewusst ignoriert (kein Blindschreiben).
      return;
  }
}

/**
 * SSOT DSP-P2-003 · Echter FFT-Abgriff für dropMONK
 * =================================================
 * Der Analyser wird LAZY über die Engine erzeugt (`createVisualAnalyser` =
 * reiner Fan-out am Master, siehe src/audio/masterStreamTap.ts). Ist kein
 * AudioContext bzw. kein verbundener V2-Sink vorhanden, liefert die Engine
 * `null` – dann meldet der Adapter `null` und dropMONK bleibt beim
 * Kanal-Pegel-Weg (Headless/Tests/Plugin OFF). Der Ziel-Puffer wird EINMAL
 * angelegt und wiederverwendet: pro Frame keine Allokation.
 */
const DROP_SPECTRUM_FFT_SIZE = 2048;

let dropAnalyser: AnalyserNode | null = null;
let dropAnalyserBuffer: Float32Array | null = null;

/** Lazy erzeugter Master-Analyser (null = kein Audio in diesem Kontext). */
function spectrumAnalyser(): AnalyserNode | null {
  if (dropAnalyser) return dropAnalyser;
  const analyser = audioEngine.createVisualAnalyser(DROP_SPECTRUM_FFT_SIZE);
  if (!analyser) return null;
  dropAnalyser = analyser;
  dropAnalyserBuffer = createFrameBuffer(analyser);
  return dropAnalyser;
}

/** Liest einen dB-Frame (getFloatFrequencyData) für die Spektralanalyse. */
function readSpectrumFrame(): SpectrumFrame | null {
  try {
    const analyser = spectrumAnalyser();
    if (!analyser) return null;
    const buffer = dropAnalyserBuffer ?? (dropAnalyserBuffer = createFrameBuffer(analyser));
    const healthRate = audioEngine.getAudioHealth().sampleRate;
    const sampleRate = Number.isFinite(healthRate) && healthRate > 0 ? healthRate : DEFAULT_SAMPLE_RATE;
    return readAnalyserFrame(analyser, buffer, sampleRate);
  } catch {
    /* Kein Audio-Kontext/Analyser → Pegel-Weg (kein Fake-Spektrum). */
    return null;
  }
}

/** Analyser-Tap wieder abhängen (Plugin OFF / Unmount). */
function releaseSpectrumTap(): void {
  const analyser = dropAnalyser;
  dropAnalyser = null;
  dropAnalyserBuffer = null;
  if (!analyser) return;
  try {
    audioEngine.disconnectVisualAnalyser(analyser);
  } catch {
    /* bereits getrennt */
  }
}

/** Adapter-Implementierung auf Basis der audioEngine. */
const audioEngineDropAdapter: DropAudioAdapter = {
  getChannels(): DropMixerChannelSnapshot[] {
    const info = audioEngine.getChannelStripInfo();
    return CHANNELS.map((id, index) => ({
      id,
      label: info[index]?.name ?? id.toUpperCase(),
      level: clamp(audioEngine.getChannelGain(id), 0, 1),
      pan: clamp(audioEngine.getChannelPan(id), -1, 1),
      muted: mutedChannels.has(id),
      soloed: false,
    }));
  },

  setChannelLevel(channelId: string, level: number): void {
    if (!isChannel(channelId)) return;
    audioEngine.setChannelGain(channelId, clamp(level, 0, 1));
  },

  setChannelPan(channelId: string, pan: number): void {
    if (!isChannel(channelId)) return;
    audioEngine.setChannelPan(channelId, clamp(pan, -1, 1));
  },

  setChannelMute(channelId: string, muted: boolean): void {
    if (!isChannel(channelId)) return;
    if (muted) {
      preMuteLevels.set(channelId, audioEngine.getChannelGain(channelId));
      mutedChannels.add(channelId);
      audioEngine.setChannelGain(channelId, 0);
    } else {
      mutedChannels.delete(channelId);
      audioEngine.setChannelGain(channelId, preMuteLevels.get(channelId) ?? 0.8);
    }
  },

  setPluginParameter(pluginId: string, parameterId: string, value: number): void {
    writePluginParameter(pluginId, parameterId, value);
  },

  getBpm(): number {
    return audioEngine.getBpm();
  },

  getActivePluginIds(): string[] {
    return audioEngine.getActivePluginIds();
  },

  // Echter FFT-Frame am Master (null = kein Audio → Pegel-Weg in der Bridge).
  readSpectrumFrame,

  // --- Einspiel-Weg (PREP-6): derselbe Pfad, den der Sprachbefehl schon nutzt --
  // pluginCommandRegistry.ts:199-214 (auto_drop) macht genau diese Kette:
  // loadTrackSample -> scheduleAtNextBar -> triggerEvent -> fadeChannelToMain.
  // Hier wird sie als Adapter-Methode verfuegbar gemacht, damit der
  // DropPluginAdapter einen Drop wirklich auf den Kanal spielen kann.
  async loadTrackSample(channelId: string, url: string | null): Promise<boolean> {
    if (!isChannel(channelId)) return false;
    await audioEngine.loadTrackSample(channelId, url);
    return true;
  },

  triggerEvent(channelId: string, velocity: number): boolean {
    if (!isChannel(channelId)) return false;
    audioEngine.triggerEvent(channelId, clamp(velocity, 0, 1));
    return true;
  },

  fadeChannelToMain(channelId: string, rampSec: number, targetDb: number): boolean {
    if (!isChannel(channelId)) return false;
    const ramp = Number.isFinite(rampSec) ? Math.max(0, rampSec) : 4;
    const db = Number.isFinite(targetDb) ? targetDb : 0;
    return audioEngine.fadeChannelToMain(channelId, ramp, db);
  },

  scheduleAtNextBar(cb: () => void): void {
    audioEngine.scheduleAtNextBar(cb);
  },
};

let detachStepListener: (() => void) | null = null;
let positionTimer: ReturnType<typeof setInterval> | null = null;
/** Takt der Positionsabfrage (ms) – trägt die Uhr bei Nicht-Haltern des Mixers, dort kommen keine Steps an. */
const POSITION_POLL_MS = 20;

/**
 * dropMONK an die Engine hängen: Adapter registrieren + Clock speisen.
 * Rückgabe: Detach-Funktion (Plugin OFF / Unmount).
 */
export function attachDropBridges(): () => void {
  setDropAudioAdapter(audioEngineDropAdapter);

  const sampleRate = audioEngine.getAudioHealth().sampleRate || 48000;
  clockBridge.initialize(audioEngine.getBpm(), sampleRate);

  // Position ab Takt 1 aus dem Transport (Halter: Worklet-Uhr, sonst gemeinsame
  // Phase der Session). Sie ist unabhängig davon, wann dropMONK geöffnet wurde.
  const follow = (): void => {
    const pos = audioEngine.getTransportPosition();
    if (pos) { clockBridge.updatePosition(pos.sixteenth, pos.segments); return; }
    clockBridge.setStopped();
    clockBridge.setBpm(audioEngine.getBpm());
    clockBridge.setTimeSignature(readProjectTimeSignature());
  };
  detachStepListener?.();
  detachStepListener = audioEngine.addStepListener(follow);
  if (positionTimer !== null) clearInterval(positionTimer);
  positionTimer = setInterval(follow, POSITION_POLL_MS);

  return () => {
    detachStepListener?.();
    detachStepListener = null;
    if (positionTimer !== null) clearInterval(positionTimer);
    positionTimer = null;
    clockBridge.reset();
    setDropAudioAdapter(null);
    // Analyser-Tap mit abhängen: kein Knoten bleibt am Master hängen.
    releaseSpectrumTap();
  };
}
