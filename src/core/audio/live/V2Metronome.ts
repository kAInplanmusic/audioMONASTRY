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
 * - Drei Stufen: Eins (hoch, voll), Schlag (normal), Unterteilung (leise).
 *   Zusammengesetzte Taktart 6/8: Schläge sind die punktierten Viertel
 *   (Achtel 1 und 4), die übrigen Achtel ticken leise mit. 7/8 hat keine
 *   eindeutige Gruppierung und klickt jede Achtel als Schlag.
 * - Betonung auf der Eins: Schlag 0 jedes Takts (Zähler über die Taktart).
 * - Der Klick wird um die Main-Latenz (Mastering-Lookahead/PDC) verzögert,
 *   damit er mit dem hörbaren Main zusammenfällt.
 * - `mixInto` addiert ausschließlich in den lokalen Monitor-Ausgang; der
 *   Main-Bus, der Backend-Main-Abgriff und andere Nutzer sehen ihn nie.
 * - Keine Allokation in `onStep`/`mixInto` (feste Warteschlange).
 *
 * TODO 2.6 I2 Count-in: `armCountIn(N)` klickt ab der nächsten Eins genau
 * Schläge/Takt × N Mal – hörbar auch bei ausgeschaltetem Metronom – und meldet
 * die folgende Eins als Aufnahmestart (`takeCountInEvent`). `cancelCountIn`
 * verwirft den Vorzähler samt noch geplanter Zwangsklicks.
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
const LEVEL_SUB = 0.3;

/** Klickstufen in der Warteschlange. */
const CLICK_SUB = 0;
const CLICK_BEAT = 1;
const CLICK_ACCENT = 2;

/**
 * Achtel je Schlaggruppe: 6/8 (zusammengesetzt) → 3, sonst 1 (jeder Klick
 * ist ein Schlag).
 */
export function clickGroupSize(value: unknown): number {
  const p = timeSignatureParts(value);
  return p.denominator === 8 && p.numerator % 3 === 0 && p.numerator > 3 ? 3 : 1;
}

/** TODO 2.6 I4: Kapazität der Taktart-Tabelle (= MAX_TEMPO_CHANGES). */
const METER_TABLE_CAPACITY = 32;

/** Count-in-Zustand (TODO 2.6 I2). */
const CI_IDLE = 0;
const CI_ARMED = 1;
const CI_RUNNING = 2;

/** Ereignisse für den Prozessor (pollen nach `onStep`, keine Allokation). */
export const COUNT_IN_EVENT_NONE = 0;
export const COUNT_IN_EVENT_BEAT = 1;
export const COUNT_IN_EVENT_DONE = 2;

export class V2Metronome {
  readonly sampleRate: number;
  private enabled = false;
  private volume = 0.5;
  private numerator = 4;
  private stepsPerClick = 4;
  private groupSize = 1;
  private beatInBar = 0;
  // TODO 2.6 I4: Taktart vor dem ersten Map-Wechsel und Taktart-Tabelle (vorallokiert).
  private baseNumerator = 4;
  private baseDenominator = 4;
  private readonly meterStart = new Float64Array(METER_TABLE_CAPACITY);
  private readonly meterNum = new Int32Array(METER_TABLE_CAPACITY);
  private readonly meterDen = new Int32Array(METER_TABLE_CAPACITY);
  private meterCount = 0;

  // Warteschlange geplanter Klicks (Samples bis zum Start ab Blockanfang).
  private readonly qDelay = new Float64Array(QUEUE_CAPACITY);
  private readonly qLevel = new Uint8Array(QUEUE_CAPACITY);
  private readonly qForced = new Uint8Array(QUEUE_CAPACITY);
  private qHead = 0;
  private qCount = 0;

  // Count-in (TODO 2.6 I2).
  private ciState = CI_IDLE;
  private ciBars = 0;
  private ciRemaining = 0;
  private ciEvent = COUNT_IN_EVENT_NONE;
  private ciEventRemaining = 0;
  private ciEventFrame = 0;
  private forcedClick = false;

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
    this.groupSize = clickGroupSize(value);
    this.baseNumerator = p.numerator;
    this.baseDenominator = p.denominator;
    if (this.beatInBar >= this.numerator) this.beatInBar = 0;
  }

  /**
   * TODO 2.6 I4: Taktartwechsel der Tempo-Map (Message-Handler, nicht
   * process()). `starts` = absolute 16tel-Positionen (Takt 1 = 0). Mit Tabelle
   * leitet `onStep` Schlag und Eins aus der absoluten Position ab.
   */
  setMeterTable(starts: ArrayLike<number>, nums: ArrayLike<number>, dens: ArrayLike<number>, count: number): void {
    const n = Math.max(0, Math.min(METER_TABLE_CAPACITY, Math.floor(count), starts.length, nums.length, dens.length));
    for (let i = 0; i < n; i++) {
      this.meterStart[i] = starts[i];
      this.meterNum[i] = nums[i] > 0 ? nums[i] : 4;
      this.meterDen[i] = dens[i] === 8 ? 8 : 4;
    }
    this.meterCount = n;
    if (n === 0) {
      this.numerator = this.baseNumerator;
      this.stepsPerClick = this.baseDenominator === 8 ? 2 : 4;
      this.groupSize = clickGroupSize({ numerator: this.baseNumerator, denominator: this.baseDenominator });
      if (this.beatInBar >= this.numerator) this.beatInBar = 0;
    }
  }

  /** Taktart an der absoluten Position setzen; false = kein Klick-Step. */
  private applyMeterAt(abs: number): boolean {
    let num = this.baseNumerator;
    let den = this.baseDenominator;
    let start = 0;
    for (let i = 0; i < this.meterCount && this.meterStart[i] <= abs; i++) {
      num = this.meterNum[i]; den = this.meterDen[i]; start = this.meterStart[i];
    }
    const spc = den === 8 ? 2 : 4;
    const pos = (abs - start) % (num * spc);
    this.numerator = num;
    this.stepsPerClick = spc;
    this.groupSize = den === 8 && num % 3 === 0 && num > 3 ? 3 : 1;
    if (pos % spc !== 0) return false;
    this.beatInBar = pos / spc;
    return true;
  }
  get beatsPerBar(): number { return this.numerator; }

  /** Transport-Start/-Stopp: nächster Schlag ist die Eins, geplante Klicks weg. */
  resetBar(): void {
    this.beatInBar = 0;
    this.qHead = 0;
    this.qCount = 0;
    this.cancelCountIn();
  }

  /**
   * TODO 2.6 I1 (Folger): Taktzähler aus einer absoluten 16tel-Position setzen
   * (nächster gefeuerter Step). Damit ist die Eins auf allen Geräten dieselbe.
   */
  alignToStep(absoluteStep: number): void {
    if (!Number.isFinite(absoluteStep)) return;
    const click = Math.ceil(absoluteStep / this.stepsPerClick);
    this.beatInBar = ((click % this.numerator) + this.numerator) % this.numerator;
  }

  /**
   * TODO 2.6 I2: Vorzähler über `bars` (1|2) Takte ab der nächsten Eins.
   * Nur Zustand setzen (Message-Handler, nicht process()).
   */
  armCountIn(bars: number): void {
    if (bars !== 1 && bars !== 2) { this.cancelCountIn(); return; }
    this.ciBars = bars;
    this.ciRemaining = 0;
    this.ciState = CI_ARMED;
    this.ciEvent = COUNT_IN_EVENT_NONE;
  }

  /** Vorzähler abbrechen; geplante Zwangsklicks werden stumm. */
  cancelCountIn(): void {
    this.ciState = CI_IDLE;
    this.ciRemaining = 0;
    this.ciEvent = COUNT_IN_EVENT_NONE;
    this.qForced.fill(0);
    if (this.forcedClick) { this.forcedClick = false; if (!this.enabled) this.remaining = 0; }
  }

  get countInActive(): boolean { return this.ciState !== CI_IDLE; }

  /**
   * Letztes Count-in-Ereignis abholen (einmalig). `countInEventRemaining`:
   * Klicks inklusive des gerade gemeldeten; `countInEventFrame`: absoluter
   * Frame des Schlags (wie an `onStep` übergeben).
   */
  takeCountInEvent(): number {
    const e = this.ciEvent;
    this.ciEvent = COUNT_IN_EVENT_NONE;
    return e;
  }
  get countInEventRemaining(): number { return this.ciEventRemaining; }
  get countInEventFrame(): number { return this.ciEventFrame; }

  /**
   * Ein gefeuerter 16tel-Step der Transport-Uhr. `offset` = Sample im aktuellen
   * Block, `latency` = Main-Latenz (Klick soll mit dem hörbaren Main kommen).
   */
  onStep(step: number, offset: number, latency = 0, frame = 0, absStep = -1): void {
    if (this.meterCount > 0 && absStep >= 0) { if (!this.applyMeterAt(absStep)) return; }
    else if (step % this.stepsPerClick !== 0) return;
    const accent = this.beatInBar === 0;
    const beatIdx = this.beatInBar;
    const level = accent ? CLICK_ACCENT : this.beatInBar % this.groupSize === 0 ? CLICK_BEAT : CLICK_SUB;
    this.beatInBar = (this.beatInBar + 1) % this.numerator;
    let forced = false;
    // TODO 2.6 I4: Vorzähler zählt Takte (nicht Klicks), damit ein Taktart-
    // wechsel der Tempo-Map im Vorzähler die Länge des jeweiligen Takts nutzt.
    // `ciRemaining` = verbleibende Vorzähler-Takte inkl. des laufenden.
    if (this.ciState === CI_ARMED && accent) {
      this.ciState = CI_RUNNING;
      this.ciRemaining = this.ciBars;
    } else if (this.ciState === CI_RUNNING && accent) {
      this.ciRemaining--;
      if (this.ciRemaining <= 0) {
        this.ciState = CI_IDLE;
        this.ciEvent = COUNT_IN_EVENT_DONE;
        this.ciEventRemaining = 0;
        this.ciEventFrame = frame;
      }
    }
    if (this.ciState === CI_RUNNING) {
      forced = true;
      this.ciEvent = COUNT_IN_EVENT_BEAT;
      // Klicks inkl. diesem: Rest des laufenden Takts + Folgetakte (konstante
      // Taktart: identisch zu Schläge/Takt × N − Klickindex).
      this.ciEventRemaining = (this.numerator - beatIdx) + (this.ciRemaining - 1) * this.numerator;
      this.ciEventFrame = frame;
    }
    if (this.qCount >= QUEUE_CAPACITY) return;
    const idx = (this.qHead + this.qCount) % QUEUE_CAPACITY;
    this.qDelay[idx] = Math.max(0, offset) + Math.max(0, Math.round(latency));
    this.qLevel[idx] = level;
    this.qForced[idx] = forced ? 1 : 0;
    this.qCount++;
  }

  /** Addiert den Klick in den lokalen Monitor-Ausgang (in place). */
  mixInto(left: Float32Array, right: Float32Array | null | undefined, length: number): void {
    let i = 0;
    while (i < length) {
      const next = this.qCount > 0 ? this.qDelay[this.qHead] : Infinity;
      const segEnd = next < length ? Math.max(i, next) : length;
      // Aus: laufenden Klick verwerfen (kein abgeschnittener Rest beim Einschalten).
      if (!this.enabled && !this.forcedClick) this.remaining = 0;
      else if (this.remaining > 0) this.renderClick(left, right, i, segEnd);
      i = segEnd;
      if (next < length && next <= i) {
        this.forcedClick = this.qForced[this.qHead] === 1;
        this.startClick(this.qLevel[this.qHead]);
        this.qHead = (this.qHead + 1) % QUEUE_CAPACITY;
        this.qCount--;
      }
    }
    for (let k = 0; k < this.qCount; k++) this.qDelay[(this.qHead + k) % QUEUE_CAPACITY] -= length;
  }

  private startClick(level: number): void {
    const accent = level === CLICK_ACCENT;
    this.remaining = this.clickLength;
    this.pos = 0;
    this.omega = (2 * Math.PI * (accent ? FREQ_ACCENT : FREQ_BEAT)) / this.sampleRate;
    this.amp = accent ? 1 : level === CLICK_BEAT ? LEVEL_BEAT : LEVEL_SUB;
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
