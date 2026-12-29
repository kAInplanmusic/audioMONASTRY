/**
 * voiceMONK · VOICE→MIDI (TODO 2.6 I2)
 * ====================================
 * Gesungene Töne vom Mikrofon als MIDI-Take. Alle Zeiten sind AudioContext-
 * Sekunden: der Take beginnt genau auf der gemeldeten Eins des Vorzählers, egal
 * wann die Meldung im Main-Thread ankommt. Tonhöhe per normierter
 * Autokorrelation, ein Messwert gehört zur Mitte seines Fensters. Grenze: die
 * Eingangs-/Ausgangslatenz des Geräts ist nicht gemessen und nicht abgezogen.
 */
import { createDeviceRateContext } from '../../utils/audioContextFactory';
import type { CaptureMidiEvent } from '../capture/eventCaptureLog';
import type { TrackType } from '../../types';

/** Analysefenster: zwei Perioden des tiefsten Tons. */
const MIN_HZ = 70;
const MAX_HZ = 1100;
const MIN_RMS = 0.01;
/** Normierte Korrelation, ab der ein Fenster als Ton gilt. */
const MIN_CLARITY = 0.8;
/** So viele gleiche Messungen machen einen Ton, so viele fehlende beenden ihn. */
const CONFIRM = 3;
const HOP_MS = 15;

export interface PitchReading {
  /** MIDI-Note; null = Stille oder kein klarer Ton. */
  note: number | null;
  rms: number;
}

/** Tonhöhe eines Fensters (Main-Thread; intern auf rund 24 kHz reduziert). */
export function detectPitch(input: Float32Array, sampleRate: number): PitchReading {
  const factor = Math.max(1, Math.floor(sampleRate / 24_000));
  const n = Math.floor(input.length / factor);
  const x = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < factor; k++) s += input[i * factor + k];
    x[i] = s / factor;
    mean += x[i] / n;
  }
  let energy = 0;
  for (let i = 0; i < n; i++) { x[i] -= mean; energy += x[i] * x[i]; }
  const rms = n > 0 ? Math.sqrt(energy / n) : 0;
  if (rms < MIN_RMS) return { note: null, rms };
  const rate = sampleRate / factor;
  const minLag = Math.max(2, Math.floor(rate / MAX_HZ));
  const maxLag = Math.min(Math.floor(n / 2), Math.ceil(rate / MIN_HZ));
  const corr = new Float32Array(maxLag + 2);
  let best = 0;
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let xy = 0;
    let xx = 0;
    let yy = 0;
    for (let i = 0; i + lag < n; i++) { xy += x[i] * x[i + lag]; xx += x[i] * x[i]; yy += x[i + lag] * x[i + lag]; }
    corr[lag] = xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0;
    if (lag >= minLag && lag <= maxLag && corr[lag] > best) best = corr[lag];
  }
  if (best < MIN_CLARITY) return { note: null, rms };
  // Erste Spitze nahe dem Höchstwert = Grundton (spätere sind Vielfache der Periode).
  for (let lag = minLag; lag <= maxLag; lag++) {
    const [a, b, c] = [corr[lag - 1], corr[lag], corr[lag + 1]];
    if (b < best * 0.93 || b < a || b < c) continue;
    const curve = a - 2 * b + c;
    const period = lag + (curve < 0 ? (0.5 * (a - c)) / curve : 0);
    return { note: Math.round(69 + 12 * Math.log2(rate / period / 440)), rms };
  }
  return { note: null, rms };
}

/** Fasst Messwerte zu Noten zusammen; Töne vor `originSec` zählen nicht. */
export class VoiceNoteTracker {
  readonly events: CaptureMidiEvent[] = [];
  private held: number | null = null;
  private candidate: number | null = null;
  private candidateCount = 0;
  private candidateSince = 0;

  constructor(private readonly track: TrackType, private readonly originSec: number) {}

  /** Liefert die Anschlagstärke, wenn mit dieser Messung eine Note beginnt. */
  push(timeSec: number, reading: PitchReading): number | null {
    if (timeSec < this.originSec) return null;
    if (reading.note === this.held) { this.candidateCount = 0; return null; }
    if (this.candidateCount === 0 || reading.note !== this.candidate) {
      this.candidate = reading.note;
      this.candidateCount = 0;
      this.candidateSince = timeSec;
    }
    if (++this.candidateCount < CONFIRM) return null;
    this.candidateCount = 0;
    this.release(this.candidateSince);
    this.held = this.candidate;
    if (this.held === null) return null;
    const velocity = Math.min(1, Math.max(0.2, reading.rms * 4));
    this.events.push({ time: this.candidateSince, kind: 'note-on', track: this.track, note: this.held, velocity });
    return velocity;
  }

  finish(endSec: number): CaptureMidiEvent[] {
    this.release(endSec);
    return this.events;
  }

  private release(timeSec: number): void {
    if (this.held === null) return;
    this.events.push({ time: timeSec, kind: 'note-off', track: this.track, note: this.held, value: 0 });
    this.held = null;
  }
}

export interface VoiceMidiTake { events: CaptureMidiEvent[]; startSec: number; endSec: number }

/** Mikrofon → Noten. `stop()` gibt Mikrofon und Knoten in jedem Fall frei. */
export class VoiceMidiRecorder {
  private readonly source: MediaStreamAudioSourceNode;
  /** Nur wenn der App-Kontext das Mikrofon nicht annimmt; die Zeit kommt immer vom App-Kontext. */
  private readonly ownCtx: AudioContext | null = null;
  private readonly analyser: AnalyserNode;
  private readonly buffer: Float32Array<ArrayBuffer>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tracker: VoiceNoteTracker | null = null;
  private startSec = 0;

  constructor(private readonly ctx: AudioContext, private readonly stream: MediaStream) {
    let source: MediaStreamAudioSourceNode;
    try {
      source = ctx.createMediaStreamSource(stream);
    } catch {
      // Firefox verbindet Mikrofon und Kontext nur bei gleicher Abtastrate: eigener Kontext in Geräterate.
      this.ownCtx = createDeviceRateContext();
      try { source = this.ownCtx.createMediaStreamSource(stream); } catch (error) { void this.ownCtx.close(); throw error; }
    }
    this.source = source;
    const analysis = this.ownCtx ?? ctx;
    this.analyser = analysis.createAnalyser();
    // Mindestens 40 ms Fenster in jeder Abtastrate (48 kHz: 2048).
    this.analyser.fftSize = 2 ** Math.ceil(Math.log2(analysis.sampleRate * 0.04));
    this.buffer = new Float32Array(this.analyser.fftSize);
    this.source.connect(this.analyser);
  }

  /** `originSec` = Eins des Vorzählers; ohne Vorzähler ab jetzt. */
  start(track: TrackType, originSec: number | null, onNote: (velocity: number) => void): void {
    this.startSec = originSec ?? this.ctx.currentTime;
    const tracker = this.tracker = new VoiceNoteTracker(track, this.startSec);
    const rate = (this.ownCtx ?? this.ctx).sampleRate;
    const half = this.analyser.fftSize / 2 / rate;
    let last = -1;
    this.timer = setInterval(() => {
      const now = this.ctx.currentTime;
      if (now === last) return;
      last = now;
      this.analyser.getFloatTimeDomainData(this.buffer);
      const velocity = tracker.push(now - half, detectPitch(this.buffer, rate));
      if (velocity !== null) onNote(velocity);
    }, HOP_MS);
  }

  /** Beendet Aufnahme und Mikrofon; null, wenn nie gestartet wurde. */
  stop(): VoiceMidiTake | null {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.source.disconnect();
    void this.ownCtx?.close();
    for (const t of this.stream.getTracks()) t.stop();
    const tracker = this.tracker;
    this.tracker = null;
    if (!tracker) return null;
    const endSec = Math.max(this.startSec, this.ctx.currentTime);
    return { events: tracker.finish(endSec), startSec: this.startSec, endSec };
  }
}
