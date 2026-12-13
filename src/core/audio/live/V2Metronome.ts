/**
 * audioMONASTRY · V2Metronome (TODO 2.6 I1/I3)
 * =============================================
 * Metronom-Klick NUR für den lokalen Monitor dieses Geräts.
 *
 * - Zeitbasis ist die Transport-Uhr des Sinks (`V2SampleClock`): der Prozessor
 *   meldet jeden gefeuerten 16tel-Step mit seinem Sample-Offset im Block
 *   (`onStep`). Kein setTimeout, keine eigene Uhr, die driften könnte.
 * - Klick auf jedem Schlag: x/4 → jede Viertel (alle 4 Steps), x/8 → jede
 *   Achtel (alle 2 Steps). BPM bleibt immer Viertel pro Minute.
 * - Betonung auf der Eins: Schlag 0 jedes Takts (Zähler über die Taktart).
 * - Der Klick wird um die Main-Latenz (Mastering-Lookahead/PDC) verzögert,
 *   damit er mit dem hörbaren Main zusammenfällt.
 * - `mixInto` addiert ausschließlich in den lokalen Monitor-Ausgang; der
 *   Main-Bus, der Backend-Main-Abgriff und andere Nutzer sehen ihn nie.
 * - Keine Allokation in `onStep`/`mixInto` (feste Warteschlange).
 *
 * An/aus und Lautstärke sind gerätebezogen; der Zähler läuft auch bei
 * ausgeschaltetem Klick weiter, damit Einschalten mitten im Takt richtig zählt.
 */

/** Unterstützte Taktarten (TODO 2.6 I3). */
export const TIME_SIGNATURES = ['4/4', '3/4', '6/8', '5/4', '7/8'] as const;
export type TimeSignature = (typeof TIME_SIGNATURES)[number];
export const DEFAULT_TIME_SIGNATURE: TimeSignature = '4/4';

export interface TimeSignatureParts {
  numerator: number;
  denominator: 4 | 8;
}

/** Ungültiges/unbekanntes → 4/4. Akzeptiert auch „6 / 8“ und {numerator, denominator}. */
export function sanitizeTimeSignature(value: unknown): TimeSignature {
  let text: string | null = null;
  if (typeof value === 'string') text = value.replace(/\s+/g, '');
  else if (value && typeof value === 'object') {
    const v = value as { numerator?: unknown; denominator?: unknown };
    if (typeof v.numerator === 'number' && typeof v.denominator === 'number') text = `${v.numerator}/${v.denominator}`;
  }
  return text !== null && (TIME_SIGNATURES as readonly string[]).includes(text) ? (text as TimeSignature) : DEFAULT_TIME_SIGNATURE;
}

export function timeSignatureParts(value: unknown): TimeSignatureParts {
  const [n, d] = sanitizeTimeSignature(value).split('/');
  return { numerator: Number(n), denominator: d === '8' ? 8 : 4 };
}

/** Anzeige „4 / 4“. */
export function timeSignatureLabel(value: unknown): string {
  const p = timeSignatureParts(value);
  return `${p.numerator} / ${p.denominator}`;
}

const QUEUE_CAPACITY = 16;
const CLICK_SECONDS = 0.02;
const FREQ_ACCENT = 1600;
const FREQ_BEAT = 1000;
const LEVEL_BEAT = 0.6;

export class V2Metronome {
  readonly sampleRate: number;
  private enabled = false;
  private volume = 0.5;
  private numerator = 4;
  private stepsPerClick = 4;
  private beatInBar = 0;

  // Warteschlange geplanter Klicks (Samples bis zum Start ab Blockanfang).
  private readonly qDelay = new Float64Array(QUEUE_CAPACITY);
  private readonly qAccent = new Uint8Array(QUEUE_CAPACITY);
  private qHead = 0;
  private qCount = 0;

  // Laufender Klick.
  private remaining = 0;
  private pos = 0;
  private omega = 0;
  private amp = 0;
  private readonly clickLength: number;
  private readonly decay: number;

  constructor(sampleRate = 48000) {
    this.sampleRate = sampleRate;
    this.clickLength = Math.max(1, Math.round(sampleRate * CLICK_SECONDS));
    // ~-60 dB am Klickende.
    this.decay = Math.exp(Math.log(0.001) / this.clickLength);
  }

  setEnabled(enabled: boolean): void { this.enabled = enabled === true; }
  get isEnabled(): boolean { return this.enabled; }

  setVolume(volume: number): void {
    if (Number.isFinite(volume)) this.volume = Math.max(0, Math.min(1, volume));
  }
  get currentVolume(): number { return this.volume; }

  setTimeSignature(value: unknown): void {
    const p = timeSignatureParts(value);
    this.numerator = p.numerator;
    this.stepsPerClick = p.denominator === 8 ? 2 : 4;
    if (this.beatInBar >= this.numerator) this.beatInBar = 0;
  }
  get beatsPerBar(): number { return this.numerator; }

  /** Transport-Start/-Stopp: nächster Schlag ist die Eins, geplante Klicks weg. */
  resetBar(): void {
    this.beatInBar = 0;
    this.qHead = 0;
    this.qCount = 0;
  }

  /**
   * Ein gefeuerter 16tel-Step der Transport-Uhr. `offset` = Sample im aktuellen
   * Block, `latency` = Main-Latenz (Klick soll mit dem hörbaren Main kommen).
   */
  onStep(step: number, offset: number, latency = 0): void {
    if (step % this.stepsPerClick !== 0) return;
    const accent = this.beatInBar === 0;
    this.beatInBar = (this.beatInBar + 1) % this.numerator;
    if (this.qCount >= QUEUE_CAPACITY) return;
    const idx = (this.qHead + this.qCount) % QUEUE_CAPACITY;
    this.qDelay[idx] = Math.max(0, offset) + Math.max(0, Math.round(latency));
    this.qAccent[idx] = accent ? 1 : 0;
    this.qCount++;
  }

  /** Addiert den Klick in den lokalen Monitor-Ausgang (in place). */
  mixInto(left: Float32Array, right: Float32Array | null | undefined, length: number): void {
    let i = 0;
    while (i < length) {
      const next = this.qCount > 0 ? this.qDelay[this.qHead] : Infinity;
      const segEnd = next < length ? Math.max(i, next) : length;
      // Aus: laufenden Klick verwerfen (kein abgeschnittener Rest beim Einschalten).
      if (!this.enabled) this.remaining = 0;
      else if (this.remaining > 0) this.renderClick(left, right, i, segEnd);
      i = segEnd;
      if (next < length && next <= i) {
        this.startClick(this.qAccent[this.qHead] === 1);
        this.qHead = (this.qHead + 1) % QUEUE_CAPACITY;
        this.qCount--;
      }
    }
    for (let k = 0; k < this.qCount; k++) this.qDelay[(this.qHead + k) % QUEUE_CAPACITY] -= length;
  }

  private startClick(accent: boolean): void {
    this.remaining = this.clickLength;
    this.pos = 0;
    this.omega = (2 * Math.PI * (accent ? FREQ_ACCENT : FREQ_BEAT)) / this.sampleRate;
    this.amp = accent ? 1 : LEVEL_BEAT;
  }

  private renderClick(left: Float32Array, right: Float32Array | null | undefined, from: number, to: number): void {
    const gain = this.amp * this.volume;
    let env = Math.pow(this.decay, this.pos);
    const stereo = right && right !== left;
    for (let i = from; i < to && this.remaining > 0; i++) {
      // cos: der erste Klick-Sample ist ungleich null (Onset messbar).
      const s = gain * env * Math.cos(this.omega * this.pos);
      left[i] += s;
      if (stereo) right[i] += s;
      env *= this.decay;
      this.pos++;
      this.remaining--;
    }
  }
}
