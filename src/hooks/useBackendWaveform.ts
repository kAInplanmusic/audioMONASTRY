import { useEffect, useRef, useState } from 'react';
import type React from 'react';
import { webRTCManager } from '../utils/WebRTCManager';

/** R16 §P3: peak/RMS of the finished backend master block. Numbers only. */
export interface BackendWaveformValue {
  frame: number;
  frames: number;
  sampleRate: number;
  peakL: number;
  peakR: number;
  rmsL: number;
  rmsR: number;
  clipped: number;
  /** Größte Pegelreduktion (dB) von Kompressorstufe und Limiter im Meldeintervall; null = Limiter aus. */
  compressorDb: number | null;
  limiterDb: number | null;
  /** masterMONK „Lautheit angleichen“: Gain vor dem Limiter (dB); 0 = aus. */
  makeupDb: number;
  /** Mastering-Ketten: Pegelreduktion je Stufe (dB ≥ 0) von masterMONK (Bus, Multiband) und dspMONK. */
  glueDb: number; mbLowDb: number; mbMidDb: number; mbHighDb: number;
  dspCompDb: number; dspMbDb: number; dspLimiterDb: number;
  receivedAt: number;
}

export type BackendWaveformState = 'missing' | 'stale' | 'live';
export const WAVEFORM_STALE_MS = 300;

/**
 * A value is only "live" while it is recent. Older or absent telemetry must be shown
 * as such; the UI is not allowed to fall back to a local meter reading.
 */
export function waveformState(value: BackendWaveformValue | null, now = Date.now()): BackendWaveformState {
  if (!value || !Number.isFinite(value.receivedAt)) return 'missing';
  return now - value.receivedAt <= WAVEFORM_STALE_MS ? 'live' : 'stale';
}

/** Tolerant parse: a malformed message is ignored instead of poisoning the display. */
export function applyWaveformMessage(
  previous: BackendWaveformValue | null,
  message: unknown,
  now = Date.now(),
): BackendWaveformValue | null {
  if (!message || typeof message !== 'object') return previous;
  const m = message as Record<string, unknown>;
  if (m.type !== 'waveform-peak') return previous;
  const num = (key: string): number | null => (typeof m[key] === 'number' && Number.isFinite(m[key]) ? m[key] as number : null);
  const peakL = num('peakL'); const peakR = num('peakR');
  const rmsL = num('rmsL'); const rmsR = num('rmsR');
  const frame = num('frame'); const frames = num('frames'); const sampleRate = num('sampleRate');
  const clipped = num('clipped');
  if (peakL === null || peakR === null || rmsL === null || rmsR === null
    || frame === null || frames === null || sampleRate === null || clipped === null) return previous;
  return { peakL, peakR, rmsL, rmsR, frame, frames, sampleRate, clipped,
    compressorDb: num('compressorDb'), limiterDb: num('limiterDb'), makeupDb: num('makeupDb') ?? 0,
    glueDb: num('glueDb') ?? 0, mbLowDb: num('mbLowDb') ?? 0, mbMidDb: num('mbMidDb') ?? 0, mbHighDb: num('mbHighDb') ?? 0,
    dspCompDb: num('dspCompDb') ?? 0, dspMbDb: num('dspMbDb') ?? 0, dspLimiterDb: num('dspLimiterDb') ?? 0, receivedAt: now };
}

/** Wie `useBackendWaveform`, zeichnet aber nur bei neuem Zustand oder Übersteuerungszähler neu; der Messwert liegt im Ref. */
export function useBackendWaveformFeed(): { latest: React.RefObject<BackendWaveformValue | null>; state: BackendWaveformState; clipped: number } {
  const latest = useRef<BackendWaveformValue | null>(null);
  const [state, setState] = useState<BackendWaveformState>('missing');
  const [clipped, setClipped] = useState(0);
  useEffect(() => {
    const show = () => { setState(waveformState(latest.current)); setClipped(latest.current?.clipped ?? 0); };
    const off = webRTCManager.onWaveformPeak((msg) => { latest.current = applyWaveformMessage(latest.current, msg); show(); });
    const timer = window.setInterval(show, 100);
    return () => { off(); window.clearInterval(timer); };
  }, []);
  return { latest, state, clipped };
}

/** Subscribes to the backend telemetry; returns the value plus its freshness. */
export function useBackendWaveform(): { value: BackendWaveformValue | null; state: BackendWaveformState } {
  const [value, setValue] = useState<BackendWaveformValue | null>(null);
  const [state, setState] = useState<BackendWaveformState>('missing');
  const valueRef = useRef<BackendWaveformValue | null>(null);

  useEffect(() => {
    const off = webRTCManager.onWaveformPeak((msg) => {
      const next = applyWaveformMessage(valueRef.current, msg);
      if (next !== valueRef.current) { valueRef.current = next; setValue(next); setState(waveformState(next)); }
    });
    const timer = window.setInterval(() => setState(waveformState(valueRef.current)), 100);
    return () => { off(); window.clearInterval(timer); };
  }, []);

  // Der Takt prüft nur das Alter; neu gezeichnet wird erst, wenn sich der Zustand ändert.
  return { value, state };
}
