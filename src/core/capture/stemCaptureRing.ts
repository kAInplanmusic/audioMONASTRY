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
 * Speicher: Blockpool statt acht voller Ringe. Jeder Kanal ist in Abschnitte
 * fester Länge geteilt; ein Abschnitt belegt erst dann einen Poolblock, wenn
 * der Kanal darin zum ersten Mal ein Sample ungleich 0 liefert (Tabelle im
 * Kopf, 0 = Stille). Damit sind alle Kanäle dabei, auch solche, die erst nach
 * dem Scharfschalten klingen, und stille Kanäle kosten nichts.
 * Den Pool legt ausschließlich der Main-Thread an: den Anfang beim
 * Scharfschalten, weitere Stücke (`growPool`) solange die Aufnahme läuft und
 * der freie Vorrat unter die Reserve fällt. Neue SharedArrayBuffer sind mit 0
 * gefüllt, Blöcke werden nie wiederverwendet.
 *
 * `beginBlock`/`writeChannel`/`commitBlock` allozieren nicht, haben kein
 * Netzwerk/Storage und verändern das Signal nicht (reiner Lese-Abgriff, keine
 * zusätzliche Latenz am Main). Ist die Kapazität erreicht oder der Pool leer,
 * endet die Aufnahme (Zustand FULL) – nichts wird überschrieben oder still
 * verworfen.
 *
 * Bewusst ohne Importe, damit das Worklet-Bundle klein bleibt.
 */

export const STEM_CAPTURE_STATE = Object.freeze({ IDLE: 0, ARMED: 1, CAPTURING: 2, STOPPED: 3, FULL: 4 } as const);

const H_STATE = 0;
const H_WRITTEN = 1;
const H_CAPACITY = 2;
const H_CHANNELS = 3;
/** Frames je Poolblock (Stereo planar: erst links, dann rechts). */
const H_BLOCK_FRAMES = 4;
/** Poolblöcke hinter dem Kopf im ersten Puffer. */
const H_FIRST_BLOCKS = 5;
/** Vom Audio-Thread belegte Poolblöcke. */
const H_USED_BLOCKS = 6;
/** Poolblöcke je nachgelegtem Stück. */
const H_GROW_BLOCKS = 7;
const HEADER_INTS = 8;
const HEADER_BYTES = HEADER_INTS * 4;
const START_BYTES = 8;
/** Höchstzahl Ringkanäle; die Kanalzuordnung (Ringkanal → Quellkanal) liegt fest im Kopf. */
const MAX_RING_CHANNELS = 32;
const MAP_BYTES = MAX_RING_CHANNELS * 4;
const TABLE_OFFSET = HEADER_BYTES + START_BYTES + MAP_BYTES;

/** Abschnitte je Kanal. */
const segmentCount = (capacity: number, blockFrames: number): number => Math.ceil(capacity / blockFrames);

export interface StemPoolOptions {
  /** Frames je Poolblock. */
  blockFrames: number;
  /** Poolblöcke beim Scharfschalten; darunter fällt der freie Vorrat nur kurz (`growPool`). */
  reserveBlocks: number;
  /** Poolblöcke je nachgelegtem Stück. */
  growBlocks: number;
}

export interface StemCaptureData {
  /** Gemeinsamer Startframe (AudioContext-Frame des ersten Blocks). */
  startFrame: number;
  frames: number;
  /** Je Kanal [links, rechts], alle gleich lang. */
  channels: [Float32Array, Float32Array][];
  /** Quellkanal-Index (0 = channel1) je Ringkanal; Standard alle Kanäle in Reihenfolge. */
  sourceChannels?: number[];
  /** Aufnahme lief bis zur Kapazitätsgrenze. */
  full: boolean;
}

export class StemCaptureRing {
  readonly buffer: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly start: Float64Array;
  private readonly map: Int32Array;
  /** Je Kanal und Abschnitt: Poolblock-Nummer + 1, 0 = Stille. */
  private readonly table: Int32Array;
  /** Pool: [0] = Blöcke im ersten Puffer, danach nachgelegte Stücke (feste Plätze). */
  private readonly chunks: (Float32Array | null)[];
  private chunkCount = 1;
  readonly capacity: number;
  readonly channelCount: number;
  private readonly blockFrames: number;
  private readonly segments: number;
  private readonly firstBlocks: number;
  private readonly growBlocks: number;
  /** Audio-Thread: der Pool war in diesem Quantum leer. */
  private dry = false;

  /**
   * Main-Thread: legt den Ring an. `sourceChannels` = Quellkanal-Indizes
   * (Standard 0..n-1). Ohne `pool` reicht der Pool sofort für alle Kanäle über
   * die volle Kapazität; mit `pool` nur für die Reserve, der Rest kommt über
   * `growPool`.
   */
  static create(channelCount: number, capacity: number, sourceChannels?: readonly number[] | null, pool?: StemPoolOptions): StemCaptureRing {
    const ch = Math.floor(channelCount);
    const cap = Math.floor(capacity);
    if (!(ch > 0 && ch <= MAX_RING_CHANNELS) || !(cap > 0)) throw new RangeError('Ungültige Stem-Capture-Größe');
    if (sourceChannels && (sourceChannels.length !== ch || sourceChannels.some((v) => !Number.isInteger(v) || v < 0))) {
      throw new RangeError('Ungültige Stem-Kanalzuordnung');
    }
    const blockFrames = pool ? Math.min(cap, Math.floor(pool.blockFrames)) : cap;
    if (!(blockFrames > 0)) throw new RangeError('Ungültige Stem-Blocklänge');
    const total = ch * segmentCount(cap, blockFrames);
    const first = pool ? Math.max(1, Math.min(total, Math.floor(pool.reserveBlocks))) : total;
    const tableBytes = total * 4;
    const buf = new SharedArrayBuffer(TABLE_OFFSET + tableBytes + first * blockFrames * 2 * 4);
    const h = new Int32Array(buf, 0, HEADER_INTS);
    const m = new Int32Array(buf, HEADER_BYTES + START_BYTES, MAX_RING_CHANNELS);
    for (let i = 0; i < ch; i++) m[i] = sourceChannels ? sourceChannels[i] : i;
    h[H_CAPACITY] = cap;
    h[H_CHANNELS] = ch;
    h[H_BLOCK_FRAMES] = blockFrames;
    h[H_FIRST_BLOCKS] = first;
    h[H_GROW_BLOCKS] = pool ? Math.max(1, Math.floor(pool.growBlocks)) : 1;
    Atomics.store(h, H_STATE, STEM_CAPTURE_STATE.ARMED);
    return new StemCaptureRing(buf);
  }

  /** Worklet: Ansicht auf einen vom Main-Thread angelegten Ring (Nachrichten-Handler, nicht process()). */
  constructor(buffer: SharedArrayBuffer) {
    this.buffer = buffer;
    const h = this.header = new Int32Array(buffer, 0, HEADER_INTS);
    this.start = new Float64Array(buffer, HEADER_BYTES, 1);
    this.map = new Int32Array(buffer, HEADER_BYTES + START_BYTES, MAX_RING_CHANNELS);
    this.capacity = h[H_CAPACITY];
    this.channelCount = h[H_CHANNELS];
    this.blockFrames = h[H_BLOCK_FRAMES];
    this.firstBlocks = h[H_FIRST_BLOCKS];
    this.growBlocks = h[H_GROW_BLOCKS];
    this.segments = segmentCount(this.capacity, this.blockFrames);
    const total = this.channelCount * this.segments;
    const dataOffset = TABLE_OFFSET + total * 4;
    if (buffer.byteLength !== dataOffset + this.firstBlocks * this.blockFrames * 8) throw new Error('Ungültiger Stem-Capture-Ring');
    this.table = new Int32Array(buffer, TABLE_OFFSET, total);
    this.chunks = new Array<Float32Array | null>(1 + Math.ceil(Math.max(0, total - this.firstBlocks) / this.growBlocks)).fill(null);
    this.chunks[0] = new Float32Array(buffer, dataOffset, this.firstBlocks * this.blockFrames * 2);
  }

  /** Quellkanal-Index des Ringkanals `index` (Audio-Thread-tauglich, keine Allokation). */
  sourceIndexOf(index: number): number { return this.map[index] ?? -1; }

  get state(): number { return Atomics.load(this.header, H_STATE); }
  get writtenFrames(): number { return Atomics.load(this.header, H_WRITTEN); }
  /** Poolblöcke, die diese Ansicht kennt. */
  get poolBlocks(): number { return this.firstBlocks + (this.chunkCount - 1) * this.growBlocks; }
  /** Vom Audio-Thread belegte Poolblöcke. */
  get usedBlocks(): number { return Atomics.load(this.header, H_USED_BLOCKS); }
  /** Bytes, die der Pool (Audiodaten) in dieser Ansicht belegt. */
  get poolBytes(): number { return this.poolBlocks * this.blockFrames * 8; }

  /**
   * Main-Thread: ein Poolstück nachlegen, wenn weniger als `reserveBlocks`
   * Blöcke frei sind (null = genug Vorrat, Höchstgröße erreicht oder Aufnahme
   * beendet). Der Rückgabewert geht an das Worklet (`addChunk`).
   */
  growPool(reserveBlocks: number): SharedArrayBuffer | null {
    const st = this.state;
    if (st !== STEM_CAPTURE_STATE.ARMED && st !== STEM_CAPTURE_STATE.CAPTURING) return null;
    if (this.chunkCount >= this.chunks.length || this.poolBlocks - this.usedBlocks >= reserveBlocks) return null;
    const chunk = new SharedArrayBuffer(this.growBlocks * this.blockFrames * 8);
    this.addChunk(chunk);
    return chunk;
  }

  /** Poolstück anhängen (Main-Thread bzw. Nachrichten-Handler des Worklets, nicht process()). */
  addChunk(buffer: SharedArrayBuffer): void {
    if (buffer.byteLength !== this.growBlocks * this.blockFrames * 8) throw new Error('Ungültiges Stem-Poolstück');
    if (this.chunkCount >= this.chunks.length) return;
    this.chunks[this.chunkCount++] = new Float32Array(buffer);
  }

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
    this.dry = false;
    return written;
  }

  /** Audio-Thread: einen Kanal (mono → beide Seiten) an `offset` schreiben. Keine Allokation. */
  writeChannel(index: number, offset: number, block: readonly Float32Array[] | null | undefined, frames: number): void {
    if (offset < 0 || index < 0 || index >= this.channelCount || this.dry) return;
    const l = block?.[0];
    if (!l) return; // Kein Signal: der Abschnitt bleibt Stille.
    const r = block[1] ?? l;
    const size = this.blockFrames;
    let done = 0;
    while (done < frames) {
      const pos = offset + done;
      const seg = Math.floor(pos / size);
      const at = pos - seg * size;
      const n = Math.min(frames - done, size - at);
      const entry = index * this.segments + seg;
      let b = this.table[entry] - 1;
      if (b < 0 && hasSignal(l, r, done, n)) {
        b = this.header[H_USED_BLOCKS];
        if (b >= this.poolBlocks) { this.dry = true; return; }
        Atomics.store(this.header, H_USED_BLOCKS, b + 1);
        this.table[entry] = b + 1;
      }
      if (b >= 0) {
        const grown = b - this.firstBlocks;
        const c = grown < 0 ? 0 : 1 + Math.floor(grown / this.growBlocks);
        const d = this.chunks[c]!;
        const baseL = (grown < 0 ? b : grown % this.growBlocks) * size * 2 + at;
        const baseR = baseL + size;
        for (let i = 0; i < n; i++) {
          const x = l[done + i];
          const y = r[done + i];
          d[baseL + i] = Number.isFinite(x) ? x : 0;
          d[baseR + i] = Number.isFinite(y) ? y : 0;
        }
      }
      done += n;
    }
  }

  /** Audio-Thread: Block abschließen (alle Kanäle sind geschrieben). Pool leer → Aufnahme endet vor diesem Block. */
  commitBlock(offset: number, frames: number): void {
    if (offset < 0) return;
    if (this.dry) {
      Atomics.compareExchange(this.header, H_STATE, STEM_CAPTURE_STATE.CAPTURING, STEM_CAPTURE_STATE.FULL);
      return;
    }
    Atomics.store(this.header, H_WRITTEN, offset + frames);
  }

  /** Main-Thread: Aufnahme beenden (Audio-Thread schreibt danach nichts mehr). */
  stop(): void {
    const st = Atomics.load(this.header, H_STATE);
    if (st === STEM_CAPTURE_STATE.ARMED || st === STEM_CAPTURE_STATE.CAPTURING) {
      Atomics.compareExchange(this.header, H_STATE, st, STEM_CAPTURE_STATE.STOPPED);
    }
  }

  /**
   * Main-Thread: Kopie der geschriebenen Frames (nach `stop()` stabil). Kanäle
   * ohne jedes Signal teilen sich EIN Stille-Array statt je zwei eigener.
   */
  read(): StemCaptureData {
    const frames = Atomics.load(this.header, H_WRITTEN);
    const size = this.blockFrames;
    const channels: [Float32Array, Float32Array][] = [];
    let silence: Float32Array | null = null;
    for (let c = 0; c < this.channelCount; c++) {
      const row = this.table.subarray(c * this.segments, (c + 1) * this.segments);
      if (row.every((v) => v === 0)) {
        silence ??= new Float32Array(frames);
        channels.push([silence, silence]);
        continue;
      }
      const left = new Float32Array(frames);
      const right = new Float32Array(frames);
      for (let seg = 0; seg * size < frames; seg++) {
        const b = row[seg] - 1;
        if (b < 0) continue;
        const grown = b - this.firstBlocks;
        const d = this.chunks[grown < 0 ? 0 : 1 + Math.floor(grown / this.growBlocks)];
        if (!d) continue;
        const base = (grown < 0 ? b : grown % this.growBlocks) * size * 2;
        const n = Math.min(size, frames - seg * size);
        left.set(d.subarray(base, base + n), seg * size);
        right.set(d.subarray(base + size, base + size + n), seg * size);
      }
      channels.push([left, right]);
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

/** Liegt in [from, from + n) ein endliches Sample ungleich 0? Keine Allokation. */
function hasSignal(l: Float32Array, r: Float32Array, from: number, n: number): boolean {
  for (let i = from; i < from + n; i++) {
    if ((l[i] !== 0 && Number.isFinite(l[i])) || (r[i] !== 0 && Number.isFinite(r[i]))) return true;
  }
  return false;
}
