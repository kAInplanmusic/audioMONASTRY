import { BACKEND_MAIN_RATES, type BackendMainRate } from '../src/core/transport/backendMainProtocol';

/**
 * In-process lossless FLAC encoder for Backend-Main blocks (stereo, 24 bit).
 *
 * Replaces one ffmpeg process per 100 ms block. A long-lived ffmpeg pipe was
 * measured as unsuitable: its raw PCM demuxer holds back one 1024-sample packet
 * and packet edges do not coincide with block edges, so every block would leave
 * the encoder only after the next one arrived (+1 block latency). This encoder
 * has no process, no queue and no lookahead: one call = one complete,
 * independently decodable FLAC stream (STREAMINFO + exactly one frame).
 * Fixed predictors (order 0..4) with partitioned Rice coding, or verbatim when
 * that is smaller; output decodes bit-exactly to the PCM24 input.
 */

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c8 = i; for (let b = 0; b < 8; b++) c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
  CRC8[i] = c8;
  let c16 = i << 8; for (let b = 0; b < 8; b++) c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
  CRC16[i] = c16;
}

class BitWriter {
  private bytes: Uint8Array; private pos = 0; private acc = 0; private bits = 0;
  constructor(capacity: number) { this.bytes = new Uint8Array(capacity); }
  /** Writes the low `count` bits of `value` (count <= 24 per call). */
  private put(value: number, count: number): void {
    this.acc = (this.acc << count) | (value & ((1 << count) - 1)); this.bits += count;
    while (this.bits >= 8) { this.bits -= 8; this.ensure(1); this.bytes[this.pos++] = (this.acc >>> this.bits) & 0xff; }
    this.acc &= (1 << this.bits) - 1;
  }
  write(value: number, count: number): void {
    while (count > 16) { count -= 16; this.put(Math.floor(value / 2 ** count) & 0xffff, 16); }
    if (count > 0) this.put(value, count);
  }
  zeros(count: number): void { while (count > 16) { this.put(0, 16); count -= 16; } if (count > 0) this.put(0, count); }
  align(): void { if (this.bits) this.put(0, 8 - this.bits); }
  get length(): number { return this.pos; }
  get data(): Uint8Array { return this.bytes.subarray(0, this.pos); }
  private ensure(n: number): void {
    if (this.pos + n <= this.bytes.length) return;
    const next = new Uint8Array(Math.max(this.bytes.length * 2, this.pos + n)); next.set(this.bytes); this.bytes = next;
  }
}

const MAX_ORDER = 4;
const MAX_PARTITION_ORDER = 6;

interface Plan { order: number; partitionOrder: number; params: number[]; bits: number }

function residuals(x: Int32Array, order: number, out: Int32Array): void {
  const n = x.length;
  for (let i = order; i < n; i++) {
    switch (order) {
      case 0: out[i] = x[i]; break;
      case 1: out[i] = x[i] - x[i - 1]; break;
      case 2: out[i] = x[i] - 2 * x[i - 1] + x[i - 2]; break;
      case 3: out[i] = x[i] - 3 * x[i - 1] + 3 * x[i - 2] - x[i - 3]; break;
      default: out[i] = x[i] - 4 * x[i - 1] + 6 * x[i - 2] - 4 * x[i - 3] + x[i - 4];
    }
  }
}

/** Rice parameter and estimated bit count for a partition with `count` values summing (zigzag) to `sum`. */
function riceParam(sum: number, count: number): { param: number; bits: number } {
  let best = { param: 0, bits: Infinity };
  const guess = Math.max(0, Math.min(30, Math.floor(Math.log2(Math.max(1, sum / count)))));
  for (let k = Math.max(0, guess - 1); k <= Math.min(30, guess + 1); k++) {
    const bits = count * (k + 1) + Math.floor(sum / 2 ** k);
    if (bits < best.bits) best = { param: k, bits };
  }
  return best;
}

const sums = new Float64Array(1 << MAX_PARTITION_ORDER);

function plan(x: Int32Array, res: Int32Array, order: number): Plan {
  const n = x.length; residuals(x, order, res);
  let maxP = 0; while (maxP < MAX_PARTITION_ORDER && n % (1 << (maxP + 1)) === 0 && (n >> (maxP + 1)) > order) maxP++;
  const finest = 1 << maxP, finestSize = n >> maxP;
  for (let part = 0; part < finest; part++) {
    let sum = 0; for (let i = part === 0 ? order : part * finestSize, end = (part + 1) * finestSize; i < end; i++) { const v = res[i]; sum += v >= 0 ? 2 * v : -2 * v - 1; }
    sums[part] = sum;
  }
  let best: Plan = { order, partitionOrder: 0, params: [], bits: Infinity };
  for (let p = maxP; p >= 0; p--) {
    const parts = 1 << p, size = n >> p; const params: number[] = []; let bits = 2 + 4;
    for (let part = 0; part < parts; part++) {
      const cost = riceParam(sums[part], part === 0 ? size - order : size);
      params.push(cost.param); bits += 5 + cost.bits;
    }
    if (bits < best.bits) best = { order, partitionOrder: p, params, bits };
    for (let part = 0; part < parts / 2; part++) sums[part] = sums[2 * part] + sums[2 * part + 1];
  }
  best.bits += 8 + order * 24;
  return best;
}

function writeSubframe(w: BitWriter, x: Int32Array, res: Int32Array): void {
  const n = x.length;
  let constant = true; for (let i = 1; i < n; i++) if (x[i] !== x[0]) { constant = false; break; }
  if (constant) { w.write(0, 8); w.write(x[0] & 0xffffff, 24); return; }
  let best: Plan | null = null;
  for (let order = 0; order <= MAX_ORDER && order < n; order++) { const candidate = plan(x, res, order); if (!best || candidate.bits < best.bits) best = candidate; }
  if (!best || best.bits >= 8 + n * 24) { w.write(0b00000010, 8); for (let i = 0; i < n; i++) w.write(x[i] & 0xffffff, 24); return; }
  residuals(x, best.order, res);
  w.write((0b001000 | best.order) << 1, 8);
  for (let i = 0; i < best.order; i++) w.write(x[i] & 0xffffff, 24);
  w.write(0b01, 2); w.write(best.partitionOrder, 4);
  const size = n >> best.partitionOrder;
  for (let part = 0; part < best.params.length; part++) {
    const k = best.params[part]; w.write(k, 5);
    for (let i = part === 0 ? best.order : part * size; i < (part + 1) * size; i++) {
      const v = res[i]; const u = v >= 0 ? 2 * v : -2 * v - 1; const q = k ? u >>> k : u;
      w.zeros(q); w.write(1, 1); if (k) w.write(u & ((1 << k) - 1), k);
    }
  }
}

/** Encodes interleaved stereo s24le into one complete FLAC stream. Lossless, deterministic. */
export function encodeMainFlacBlock(pcm: Buffer, sampleRate: BackendMainRate): Buffer {
  if (!BACKEND_MAIN_RATES.includes(sampleRate) || pcm.length === 0 || pcm.length % 6 || pcm.length > sampleRate * 6 / 4) throw new Error('Invalid FLAC input');
  const n = pcm.length / 6;
  const left = new Int32Array(n), right = new Int32Array(n), res = new Int32Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 6) {
    left[i] = ((pcm[o] | (pcm[o + 1] << 8) | (pcm[o + 2] << 16)) << 8) >> 8;
    right[i] = ((pcm[o + 3] | (pcm[o + 4] << 8) | (pcm[o + 5] << 16)) << 8) >> 8;
  }
  const w = new BitWriter(pcm.length + 1024);
  // Stream marker + last STREAMINFO block.
  w.write(0x664c6143, 32); w.write(0x80, 8); w.write(34, 24);
  // A single (last) frame may be shorter than the 16-sample minimum block size.
  const declared = Math.max(16, n);
  w.write(declared, 16); w.write(declared, 16); w.write(0, 24); w.write(0, 24);
  w.write(sampleRate, 20); w.write(1, 3); w.write(23, 5); w.write(0, 4); w.write(n, 32);
  w.zeros(128);
  const frameStart = w.length;
  // Frame header: fixed blocking, 16-bit block size, rate from STREAMINFO, independent L/R, 24 bit, frame 0.
  w.write(0b11111111111110, 14); w.write(0, 1); w.write(0, 1);
  w.write(0b0111, 4); w.write(0b0000, 4); w.write(0b0001, 4); w.write(0b110, 3); w.write(0, 1);
  w.write(0, 8); w.write(n - 1, 16);
  let crc8 = 0; const head = w.data; for (let i = frameStart; i < head.length; i++) crc8 = CRC8[crc8 ^ head[i]];
  w.write(crc8, 8);
  writeSubframe(w, left, res); writeSubframe(w, right, res);
  w.align();
  let crc16 = 0; const frame = w.data; for (let i = frameStart; i < frame.length; i++) crc16 = ((crc16 << 8) & 0xffff) ^ CRC16[(crc16 >> 8) ^ frame[i]];
  w.write(crc16, 16);
  return Buffer.from(w.data);
}
