/**
 * dropMONK – Clock Synchronization Bridge
 * ======================================
 * Synchronisiert Drops mit der Master-Clock (taktgenauer Recall).
 * Die App-Schicht speist updateClock() aus dem Transport/Step-Listener,
 * ohne dass der Core Plattform-APIs kennt.
 *
 * TODO 2.6 I3: Takt = Projekt-Taktart (`setTimeSignature`, Standard 4/4).
 * `currentBeat` zählt in der Einheit der Taktart (6/8: Achtel), Takt-Raster
 * ('1bar' …) nutzen die Taktlänge in Vierteln aus `meter.ts`.
 */
import { barLengthBeats, beatUnitQuarters } from '../audio/live/meter';
import { sanitizeTimeSignature, timeSignatureParts, type TimeSignature } from '../audio/live/V2Metronome';

/**
 * Clock State
 */
export interface ClockState {
  isRunning: boolean;
  bpm: number;
  currentBeat: number; // 0..Zähler-1 (Einheit der Taktart; 4/4: 0..3)
  currentBar: number; // Global bar counter
  sampleRate: number;
  currentSample: number;
}

/**
 * Quantization Level
 */
export type QuantizationLevel = '1beat' | '2beat' | '1bar' | '2bar' | '4bar' | '8bar';

/** Viertel pro Quantisierungsraster; Takte in der Projekt-Taktart (4/4: 4/8/16/32). */
export function quantizationBeats(q: QuantizationLevel, timeSignature: unknown = '4/4'): number {
  switch (q) {
    case '1beat': return 1;
    case '2beat': return 2;
    case '1bar': return barLengthBeats(timeSignature);
    case '2bar': return 2 * barLengthBeats(timeSignature);
    case '4bar': return 4 * barLengthBeats(timeSignature);
    case '8bar': return 8 * barLengthBeats(timeSignature);
  }
}

/**
 * Clock Synchronization Bridge
 * Schedules drops to align with bar/beat boundaries
 */
export class ClockBridge {
  private clockState: ClockState = {
    isRunning: false,
    bpm: 120,
    currentBeat: 0,
    currentBar: 0,
    sampleRate: 44100,
    currentSample: 0,
  };

  private timeSignature: TimeSignature = '4/4';

  private callbacks: Map<string, (state: ClockState) => void> = new Map();
  private scheduledDrops: Array<{
    id: string;
    targetSample: number;
    callback: () => void;
  }> = [];

  /**
   * Initialize clock bridge (BPM/SampleRate vom Transport).
   */
  initialize(bpm: number, sampleRate: number): void {
    if (Number.isFinite(bpm) && bpm > 0) this.clockState.bpm = bpm;
    if (Number.isFinite(sampleRate) && sampleRate > 0) this.clockState.sampleRate = sampleRate;
  }

  /** Tempo-Änderung übernehmen. */
  /** Projekt-Taktart (`desk.timeSig`); ungültig → 4/4. */
  setTimeSignature(value: unknown): void {
    this.timeSignature = sanitizeTimeSignature(value);
  }

  getTimeSignature(): TimeSignature {
    return this.timeSignature;
  }

  setBpm(bpm: number): void {
    if (Number.isFinite(bpm) && bpm > 0) this.clockState.bpm = bpm;
  }

  /**
   * Update clock state
   * Called frequently (e.g., from audio worklet / step listener)
   */
  updateClock(currentSample: number, isRunning: boolean): void {
    this.clockState.isRunning = isRunning;
    this.clockState.currentSample = Math.max(0, currentSample);

    const samplesPerCount = this.getSamplesPerBeat() * beatUnitQuarters(this.timeSignature);
    const currentCount = Math.floor(this.clockState.currentSample / samplesPerCount);
    const countsPerBar = timeSignatureParts(this.timeSignature).numerator;

    this.clockState.currentBeat = currentCount % countsPerBar;
    this.clockState.currentBar = Math.floor(currentCount / countsPerBar);

    this._processScheduledDrops();
    this._broadcastClockUpdate();
  }

  /**
   * Get current clock state
   */
  getClockState(): ClockState {
    return { ...this.clockState };
  }

  /** Samples pro Beat beim aktuellen Tempo. */
  getSamplesPerBeat(): number {
    return (this.clockState.sampleRate * 60) / this.clockState.bpm;
  }

  /**
   * Get samples to next beat
   */
  getSamplesToNextBeat(): number {
    return this.getSamplesToQuantization('1beat');
  }

  /**
   * Get samples to next bar
   */
  getSamplesToNextBar(): number {
    return this.getSamplesToQuantization('1bar');
  }

  /**
   * Samples bis zum nächsten Quantisierungspunkt
   */
  getSamplesToQuantization(quantization: QuantizationLevel): number {
    const samplesPerQuantum = this.getSamplesPerBeat() * quantizationBeats(quantization, this.timeSignature);
    const samplesInCurrent = this.clockState.currentSample % samplesPerQuantum;
    return Math.ceil(samplesPerQuantum - samplesInCurrent);
  }

  /**
   * Verzögerung bis zum Quantisierungspunkt (Samples).
   * Beibehalten für Abwärtskompatibilität.
   */
  getDelayToQuantization(quantization: QuantizationLevel): number {
    return this.getSamplesToQuantization(quantization);
  }

  /**
   * Verzögerung bis zum Quantisierungspunkt in Millisekunden.
   */
  getDelayToQuantizationMs(quantization: QuantizationLevel): number {
    return (this.getSamplesToQuantization(quantization) / this.clockState.sampleRate) * 1000;
  }

  /**
   * Schedule a drop on next quantization point
   */
  scheduleDrop(callback: () => void, quantization: QuantizationLevel = '4bar'): string {
    const targetSample = this.clockState.currentSample + this.getSamplesToQuantization(quantization);
    const id = `drop_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    this.scheduledDrops.push({ id, targetSample, callback });
    return id;
  }

  /**
   * Cancel scheduled drop
   */
  cancelScheduledDrop(id: string): void {
    this.scheduledDrops = this.scheduledDrops.filter((d) => d.id !== id);
  }

  /** Anzahl wartender Drops (Diagnose/Tests). */
  getScheduledCount(): number {
    return this.scheduledDrops.length;
  }

  /**
   * Process scheduled drops
   */
  private _processScheduledDrops(): void {
    if (this.scheduledDrops.length === 0) return;

    const due = this.scheduledDrops.filter((d) => this.clockState.currentSample >= d.targetSample);
    if (due.length === 0) return;

    this.scheduledDrops = this.scheduledDrops.filter(
      (d) => this.clockState.currentSample < d.targetSample
    );

    for (const drop of due) {
      try {
        drop.callback();
      } catch (err) {
        console.error('[ClockBridge] scheduled drop failed:', err);
      }
    }
  }

  /**
   * Register callback for clock updates
   */
  onClockUpdate(id: string, callback: (state: ClockState) => void): void {
    this.callbacks.set(id, callback);
  }

  /**
   * Unregister callback
   */
  offClockUpdate(id: string): void {
    this.callbacks.delete(id);
  }

  /**
   * Broadcast clock update
   */
  private _broadcastClockUpdate(): void {
    if (this.callbacks.size === 0) return;
    for (const callback of this.callbacks.values()) {
      try {
        callback(this.getClockState());
      } catch (err) {
        console.error('[ClockBridge] clock listener failed:', err);
      }
    }
  }

  /** Reset (Tests/Transport-Stop). */
  reset(): void {
    this.clockState.currentSample = 0;
    this.clockState.currentBar = 0;
    this.clockState.currentBeat = 0;
    this.clockState.isRunning = false;
    this.scheduledDrops = [];
  }

  /**
   * Time to milliseconds
   */
  static barToMs(bars: number, bpm: number, timeSignature: unknown = '4/4'): number {
    return (bars * 60000 * barLengthBeats(timeSignature)) / bpm;
  }

  /**
   * Milliseconds to bars
   */
  static msToBar(ms: number, bpm: number, timeSignature: unknown = '4/4'): number {
    return (ms * bpm) / (60000 * barLengthBeats(timeSignature));
  }
}

export const clockBridge = new ClockBridge();
