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

const clamp = (v: number, min: number, max: number): number =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : min;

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
      muted: false,
      soloed: false,
    }));
  },

  getBpm(): number {
    return audioEngine.getBpm();
  },

  getActivePluginIds(): string[] {
    return audioEngine.getActivePluginIds();
  },

  // Echter FFT-Frame am Master (null = kein Audio → Pegel-Weg in der Bridge).
  readSpectrumFrame,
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
