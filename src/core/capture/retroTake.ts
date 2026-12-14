/**
 * recordMONK · Rückwirkende Aufnahme und frame-genauer Count-in (TODO J3, I2)
 * ==========================================================================
 * Reine Hilfsfunktionen (kein AudioContext), direkt testbar.
 *
 * J3: „Letzte 60 s übernehmen" kopiert den Capture-Ring (Float32-PCM des
 * V2-Ausgangs) und kodiert ihn als 32-Bit-Float-WAV – bitgleich zum Ring.
 * Der Take geht wie jeder Take über `addSample` auf den Server; der Download
 * wählt danach das Format (16/24/32f/FLAC). Nichts bleibt auf dem Gerät.
 *
 * I2: MediaRecorder startet beim Vorzähler schon VOR der Eins; der Audio-Thread
 * meldet den Frame der Eins. Nach dem Stopp wird der dekodierte Take um
 * (Eins − Startframe) Frames vorne gekürzt, damit er auf der Eins beginnt.
 */
import { encodeWav } from '../../utils/wavEncode';

export const RETRO_TAKE_SECONDS = 60;

export interface RetroTake {
  channels: [Float32Array, Float32Array];
  sampleRate: number;
  frames: number;
  /** Ring war voll: genau `RETRO_TAKE_SECONDS × sampleRate` Frames. */
  complete: boolean;
}

/** Liest die letzten 60 s aus dem Ring (Main-Thread, nicht im Audio-Thread). */
export function buildRetroTake(
  read: (seconds: number) => [Float32Array, Float32Array],
  sampleRate: number,
  seconds = RETRO_TAKE_SECONDS,
): RetroTake | null {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return null;
  const [l, r] = read(seconds);
  const frames = Math.min(l.length, r.length);
  if (frames === 0) return null;
  return {
    channels: [l.subarray(0, frames), r.subarray(0, frames)],
    sampleRate,
    frames,
    complete: frames === Math.floor(seconds * sampleRate),
  };
}

/** 32-Bit-Float-WAV: Samples unverändert (kein Dither, kein Clamping). */
export function retroTakeWav(take: RetroTake): Blob {
  return encodeWav(take.channels, take.sampleRate, { format: 'float32' });
}

/**
 * Frames, die vorne vom Take abgeschnitten werden (in der Rate des
 * dekodierten Takes). `downbeatFrame`/`startFrame` sind AudioContext-Frames.
 * Liegt die Eins vor dem Start (sollte nicht vorkommen), wird nichts gekürzt.
 */
export function countInTrimFrames(
  downbeatFrame: number,
  startFrame: number,
  contextRate: number,
  takeRate = contextRate,
): number {
  if (![downbeatFrame, startFrame, contextRate, takeRate].every(Number.isFinite)) return 0;
  if (contextRate <= 0 || takeRate <= 0) return 0;
  const d = downbeatFrame - startFrame;
  if (d <= 0) return 0;
  return Math.round((d * takeRate) / contextRate);
}

/** Kürzt alle Kanäle vorne um `frames` (Kopie; nie negativ). */
export function trimLeadingFrames(channels: readonly Float32Array[], frames: number): Float32Array[] {
  const n = Math.max(0, Math.floor(frames));
  return channels.map((ch) => ch.slice(Math.min(n, ch.length)));
}
