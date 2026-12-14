/**
 * audioMONASTRY · Stem-Capture-Ring (TODO J5)
 * ===========================================
 * Kanalgetrennter Abgriff der acht V2-Quellkanäle NACH dem Kanalzug
 * (Filter → Gain → Pan, also genau das, was in den Main-Bus geht). Der
 * Audio-Thread schreibt alle Kanäle eines Render-Quantums an DENSELBEN
 * Schreibindex – die Stems sind dadurch per Konstruktion sampleguenau
 * ausgerichtet und haben einen gemeinsamen Startframe (`currentFrame` des
 * ersten geschriebenen Blocks).
 *
 * Speicher wird ausschließlich beim Scharfschalten im Main-Thread angelegt
 * (SharedArrayBuffer fester Kapazität). `beginBlock`/`writeChannel`/
 * `commitBlock` allozieren nicht, haben kein Netzwerk/Storage und verändern
 * das Signal nicht (reiner Lese-Abgriff, keine zusätzliche Latenz am Main).
 * Ist der Puffer voll, endet die Aufnahme (Zustand FULL) – nichts wird
 * überschrieben oder still verworfen.
 *
 * Bewusst ohne Importe, damit das Worklet-Bundle klein bleibt.
 */

export const STEM_CAPTURE_STATE = Object.freeze({ IDLE: 0, ARMED: 1, CAPTURING: 2, STOPPED: 3, FULL: 4 } as const);

const H_STATE = 0;
const H_WRITTEN = 1;
const H_CAPACITY = 2;
const H_CHANNELS = 3;
const HEADER_INTS = 8;
const HEADER_BYTES = HEADER_INTS * 4;
const START_BYTES = 8;
/** Höchstzahl Ringkanäle; die Kanalzuordnung (Ringkanal → Quellkanal) liegt fest im Kopf. */
const MAX_RING_CHANNELS = 32;
const MAP_BYTES = MAX_RING_CHANNELS * 4;
const DATA_OFFSET = HEADER_BYTES + START_BYTES + MAP_BYTES;

/** Bytes, die ein Ring mit `channels` Stereo-Kanälen und `capacity` Frames braucht. */
export function stemCaptureBytes(channels: number, capacity: number): number {
  return DATA_OFFSET + channels * 2 * capacity * 4;
}

/**
 * Kanäle, die beim Scharfschalten Speicher bekommen: gültige, eindeutige,
 * sortierte Indizes < `total`. Leer/ungültig → alle Kanäle (sicherer Rückfall,
 * damit nichts unbemerkt fehlt). Kanäle, die erst NACH dem Scharfschalten
 * aktiv werden, sind in dieser Aufnahme nicht enthalten (neu scharfschalten).
 */
export function stemArmChannels(active: readonly number[] | null | undefined, total: number): number[] {
  const set = new Set((active ?? []).filter((v) => Number.isInteger(v) && v >= 0 && v < total));
  const out = [...set].sort((a, b) => a - b);
  return out.length > 0 ? out : Array.from({ length: total }, (_, i) => i);
}

export interface StemCaptureData {
  /** Gemeinsamer Startframe (AudioContext-Frame des ersten Blocks). */
  startFrame: number;
  frames: number;
  /** Je Kanal [links, rechts], alle gleich lang. */
  channels: [Float32Array, Float32Array][];
  /** Quellkanal-Index (0 = channel1) je Ringkanal; nur die beim Scharfschalten aktiven Kanäle. */
  sourceChannels?: number[];
  /** Aufnahme lief bis zur Kapazitätsgrenze. */
  full: boolean;
}

export class StemCaptureRing {
  readonly buffer: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly start: Float64Array;
  private readonly data: Float32Array;
  private readonly map: Int32Array;
  readonly capacity: number;
  readonly channelCount: number;

  /**
   * Main-Thread: legt den Ring an (einzige Allokation, beim Scharfschalten).
   * `sourceChannels` = Quellkanal-Indizes, die belegt werden (Standard 0..n-1);
   * Speicher wird nur für diese Kanäle angelegt.
   */
  static create(channelCount: number, capacity: number, sourceChannels?: readonly number[]): StemCaptureRing {
    const ch = Math.floor(channelCount);
    const cap = Math.floor(capacity);
    if (!(ch > 0 && ch <= MAX_RING_CHANNELS) || !(cap > 0)) throw new RangeError('Ungültige Stem-Capture-Größe');
    if (sourceChannels && (sourceChannels.length !== ch || sourceChannels.some((v) => !Number.isInteger(v) || v < 0))) {
      throw new RangeError('Ungültige Stem-Kanalzuordnung');
    }
    const buf = new SharedArrayBuffer(stemCaptureBytes(ch, cap));
    const h = new Int32Array(buf, 0, HEADER_INTS);
    const m = new Int32Array(buf, HEADER_BYTES + START_BYTES, MAX_RING_CHANNELS);
    for (let i = 0; i < ch; i++) m[i] = sourceChannels ? sourceChannels[i] : i;
    h[H_CAPACITY] = cap;
    h[H_CHANNELS] = ch;
    Atomics.store(h, H_STATE, STEM_CAPTURE_STATE.ARMED);
    return new StemCaptureRing(buf);
  }

  /** Worklet: Ansicht auf einen vom Main-Thread angelegten Ring (Nachrichten-Handler, nicht process()). */
  constructor(buffer: SharedArrayBuffer) {
    this.buffer = buffer;
    this.header = new Int32Array(buffer, 0, HEADER_INTS);
    this.start = new Float64Array(buffer, HEADER_BYTES, 1);
    this.map = new Int32Array(buffer, HEADER_BYTES + START_BYTES, MAX_RING_CHANNELS);
    this.capacity = this.header[H_CAPACITY];
    this.channelCount = this.header[H_CHANNELS];
    if (buffer.byteLength !== stemCaptureBytes(this.channelCount, this.capacity)) throw new Error('Ungültiger Stem-Capture-Ring');
    this.data = new Float32Array(buffer, DATA_OFFSET, this.channelCount * 2 * this.capacity);
  }

  /** Quellkanal-Index des Ringkanals `index` (Audio-Thread-tauglich, keine Allokation). */
  sourceIndexOf(index: number): number { return this.map[index] ?? -1; }

  get state(): number { return Atomics.load(this.header, H_STATE); }
  get writtenFrames(): number { return Atomics.load(this.header, H_WRITTEN); }

  /**
   * Audio-Thread: Beginn eines Blocks. Liefert den Schreib-Offset oder -1
   * (nicht scharf / gestoppt / voll). Der erste Block setzt den Startframe.
   */
  beginBlock(currentFrame: number, frames: number): number {
    const st = Atomics.load(this.header, H_STATE);
    if (st !== STEM_CAPTURE_STATE.ARMED && st !== STEM_CAPTURE_STATE.CAPTURING) return -1;
    const written = Atomics.load(this.header, H_WRITTEN);
    if (written + frames > this.capacity) {
      Atomics.compareExchange(this.header, H_STATE, st, STEM_CAPTURE_STATE.FULL);
      return -1;
    }
    if (st === STEM_CAPTURE_STATE.ARMED) {
      this.start[0] = currentFrame;
      if (Atomics.compareExchange(this.header, H_STATE, STEM_CAPTURE_STATE.ARMED, STEM_CAPTURE_STATE.CAPTURING) !== STEM_CAPTURE_STATE.ARMED) return -1;
    }
    return written;
  }

  /** Audio-Thread: einen Kanal (mono → beide Seiten) an `offset` schreiben. Keine Allokation. */
  writeChannel(index: number, offset: number, block: readonly Float32Array[] | null | undefined, frames: number): void {
    if (offset < 0 || index < 0 || index >= this.channelCount) return;
    const cap = this.capacity;
    const l = block?.[0];
    const r = block?.[1] ?? l;
    const baseL = index * 2 * cap + offset;
    const baseR = baseL + cap;
    const d = this.data;
    for (let i = 0; i < frames; i++) {
      const a = l ? l[i] : 0;
      const b = r ? r[i] : 0;
      d[baseL + i] = Number.isFinite(a) ? a : 0;
      d[baseR + i] = Number.isFinite(b) ? b : 0;
    }
  }

  /** Audio-Thread: Block abschließen (alle Kanäle sind geschrieben). */
  commitBlock(offset: number, frames: number): void {
    if (offset < 0) return;
    Atomics.store(this.header, H_WRITTEN, offset + frames);
  }

  /** Main-Thread: Aufnahme beenden (Audio-Thread schreibt danach nichts mehr). */
  stop(): void {
    const st = Atomics.load(this.header, H_STATE);
    if (st === STEM_CAPTURE_STATE.ARMED || st === STEM_CAPTURE_STATE.CAPTURING) {
      Atomics.compareExchange(this.header, H_STATE, st, STEM_CAPTURE_STATE.STOPPED);
    }
  }

  /** Main-Thread: Kopie der geschriebenen Frames (nach `stop()` stabil). */
  read(): StemCaptureData {
    const frames = Atomics.load(this.header, H_WRITTEN);
    const cap = this.capacity;
    const channels: [Float32Array, Float32Array][] = [];
    for (let c = 0; c < this.channelCount; c++) {
      const base = c * 2 * cap;
      channels.push([this.data.slice(base, base + frames), this.data.slice(base + cap, base + cap + frames)]);
    }
    return {
      startFrame: frames > 0 ? Math.round(this.start[0]) : 0,
      frames,
      channels,
      sourceChannels: Array.from(this.map.subarray(0, this.channelCount)),
      full: this.state === STEM_CAPTURE_STATE.FULL,
    };
  }
}
