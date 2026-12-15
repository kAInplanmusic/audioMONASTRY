/**
 * spatialMONK · echte Post-Router-Messung (TODO 5.1 „Echte Messung“).
 *
 * Pipeline: Renderer (V2PreStereoSpatialBus, Post-DSP/Post-Kanalzuordnung)
 * → SpatialPcmTransport → Monitor-Worklet → `PostRouterMeterWriter`
 * (Audio-Thread, keine Allokation, kein Warten) → begrenzter Ring aus
 * vorbelegten Slots (SharedArrayBuffer) → `PostRouterMeterReader`
 * (Haupt-Thread, 20–30 Hz) → SpatialMeterBridge → Visualisierung.
 *
 * Der Audio-Thread schreibt nur; er wartet nie auf den Leser. Ein überholter
 * Slot wird vom Leser über den Seqlock-Wächter erkannt und verworfen.
 */
export const METER_RING_SLOTS = 8;
export const METER_SNAPSHOT_HZ = 25;
export const METER_ACTIVE_THRESHOLD_DBFS = -72;
const ACTIVE = Math.pow(10, METER_ACTIVE_THRESHOLD_DBFS / 20);
const SLOT_HEADER = 4; // sequence, endFrame, frameLength, underruns
const PER_CHANNEL = 3; // peak, rms, flags

/** Statusbits je Satellit (Anzeige ohne falsche LEDs). */
export const METER_FLAG = {
  clip: 1,
  muted: 2,
  disconnected: 4,
  unassigned: 8,
} as const;

export interface SpatialMeterRingShared {
  control: SharedArrayBuffer | ArrayBuffer;
  data: SharedArrayBuffer | ArrayBuffer;
  channels: number;
  sampleRate: number;
  intervalFrames: number;
}

/** Schnappschuss-Takt auf 128er-Quanten gerundet, innerhalb 20–30 Hz. */
export function meterIntervalFrames(sampleRate: number, hz = METER_SNAPSHOT_HZ): number {
  if (!(sampleRate >= 8000 && sampleRate <= 192000)) throw new RangeError('Invalid sample rate');
  if (!(hz >= 20 && hz <= 30)) throw new RangeError('Meter rate must be 20–30 Hz');
  return Math.max(128, Math.round(sampleRate / hz / 128) * 128);
}

/** Vorbelegter Ring; ohne SharedArrayBuffer (Tests) mit ArrayBuffer im selben Thread. */
export function createSpatialMeterRing(channels: number, sampleRate: number,
  shared = typeof SharedArrayBuffer !== 'undefined'): SpatialMeterRingShared {
  if (!Number.isSafeInteger(channels) || channels < 1 || channels > 64) throw new RangeError('Invalid channels');
  const Buf = shared ? SharedArrayBuffer : ArrayBuffer;
  return {
    channels, sampleRate, intervalFrames: meterIntervalFrames(sampleRate),
    control: new Buf((1 + METER_RING_SLOTS) * 4),
    data: new Buf(METER_RING_SLOTS * (SLOT_HEADER + PER_CHANNEL * channels) * 8),
  };
}

function views(ring: SpatialMeterRingShared): { control: Int32Array; data: Float64Array; stride: number } {
  const stride = SLOT_HEADER + PER_CHANNEL * ring.channels;
  if (ring.control.byteLength !== (1 + METER_RING_SLOTS) * 4 ||
    ring.data.byteLength !== METER_RING_SLOTS * stride * 8) throw new RangeError('Invalid meter ring');
  return { control: new Int32Array(ring.control), data: new Float64Array(ring.data), stride };
}

/** Audio-Thread-Seite. Alle Puffer im Konstruktor; `accumulate` allokiert nicht. */
export class PostRouterMeterWriter {
  readonly channels: number;
  readonly intervalFrames: number;
  private readonly control: Int32Array;
  private readonly data: Float64Array;
  private readonly stride: number;
  private readonly peak: Float64Array;
  private readonly energy: Float64Array;
  private readonly flags: Uint8Array;
  /** Dauerhafter Status vom Haupt-Thread (stumm/nicht zugeordnet). */
  private readonly staticFlags: Uint8Array;
  private frames = 0;
  private underruns = 0;
  private sequence = 0;
  constructor(ring: SpatialMeterRingShared) {
    const v = views(ring);
    this.channels = ring.channels; this.intervalFrames = ring.intervalFrames;
    this.control = v.control; this.data = v.data; this.stride = v.stride;
    this.peak = new Float64Array(ring.channels);
    this.energy = new Float64Array(ring.channels);
    this.flags = new Uint8Array(ring.channels);
    this.staticFlags = new Uint8Array(ring.channels);
  }
  /** Nicht im Render-Callback; Nachricht vom Haupt-Thread. */
  setChannelStatus(channel: number, muted: boolean, unassigned: boolean): void {
    if (channel < 0 || channel >= this.channels) return;
    this.staticFlags[channel] = (muted ? METER_FLAG.muted : 0) | (unassigned ? METER_FLAG.unassigned : 0);
  }
  /** Kanal hatte in diesem Block keine Eingangsdaten. */
  markDisconnected(channel: number): void {
    if (channel >= 0 && channel < this.channels) this.flags[channel] |= METER_FLAG.disconnected;
  }
  markUnderrun(): void { this.underruns++; }
  /**
   * Echte Post-Router-Samples eines Blocks. `endFrame` = Sample-Zeit nach dem
   * Block (AudioContext-Frames). Veröffentlicht bei Erreichen des Takts.
   */
  accumulate(block: readonly Float32Array[], frames: number, endFrame: number): boolean {
    for (let c = 0; c < this.channels; c++) {
      const pcm = block[c];
      if (!pcm) { this.flags[c] |= METER_FLAG.disconnected; continue; }
      let peak = this.peak[c], energy = this.energy[c];
      const n = frames < pcm.length ? frames : pcm.length;
      for (let i = 0; i < n; i++) {
        const x = pcm[i];
        const s = x === x && x !== Infinity && x !== -Infinity ? x : 0;
        const a = s < 0 ? -s : s;
        if (a > peak) peak = a;
        energy += s * s;
      }
      if (peak >= 1) this.flags[c] |= METER_FLAG.clip;
      this.peak[c] = peak; this.energy[c] = energy;
    }
    this.frames += frames;
    if (this.frames < this.intervalFrames) return false;
    this.publish(endFrame);
    return true;
  }
  private publish(endFrame: number): void {
    const seq = this.sequence + 1;
    const slot = seq % METER_RING_SLOTS;
    const guard = slot + 1;
    Atomics.store(this.control, guard, seq * 2 - 1);
    const d = this.data, base = slot * this.stride;
    d[base] = seq; d[base + 1] = endFrame; d[base + 2] = this.frames; d[base + 3] = this.underruns;
    for (let c = 0; c < this.channels; c++) {
      const o = base + SLOT_HEADER + c * PER_CHANNEL;
      d[o] = this.peak[c];
      d[o + 1] = Math.sqrt(this.energy[c] / this.frames);
      d[o + 2] = this.flags[c] | this.staticFlags[c];
    }
    Atomics.store(this.control, guard, seq * 2);
    Atomics.store(this.control, 0, seq);
    this.sequence = seq;
    this.frames = 0; this.underruns = 0;
    this.peak.fill(0); this.energy.fill(0); this.flags.fill(0);
  }
}

export interface PostRouterChannelMeter {
  channel: number; peak: number; rms: number;
  /** LED: nur aus gemessenem Pegel; nie für getrennte/nicht zugeordnete Kanäle. */
  active: boolean; clipped: boolean; muted: boolean; disconnected: boolean; unassigned: boolean;
}
export interface PostRouterSnapshot {
  sequence: number; sampleRate: number; frameLength: number; endFrame: number;
  underruns: number;
  /** Alter des Schnappschusses beim Lesen (ms) = Mess-/Anzeigeverzug; null ohne Uhr. */
  latencyMs: number | null;
  channels: PostRouterChannelMeter[];
}

/** Haupt-Thread-Seite; liest nur den neuesten vollständigen Slot. */
export class PostRouterMeterReader {
  private readonly control: Int32Array;
  private readonly data: Float64Array;
  private readonly stride: number;
  private lastSequence = 0;
  constructor(private readonly ring: SpatialMeterRingShared) {
    const v = views(ring);
    this.control = v.control; this.data = v.data; this.stride = v.stride;
  }
  /** Neuer Schnappschuss oder `null` (nichts Neues / gerade überschrieben). */
  read(nowFrame: number | null = null): PostRouterSnapshot | null {
    const seq = Atomics.load(this.control, 0);
    if (seq === 0 || seq === this.lastSequence) return null;
    const slot = seq % METER_RING_SLOTS, guard = slot + 1;
    if (Atomics.load(this.control, guard) !== seq * 2) return null;
    const d = this.data, base = slot * this.stride;
    const endFrame = d[base + 1], frameLength = d[base + 2], underruns = d[base + 3];
    const channels: PostRouterChannelMeter[] = [];
    for (let c = 0; c < this.ring.channels; c++) {
      const o = base + SLOT_HEADER + c * PER_CHANNEL;
      const flags = d[o + 2];
      const disconnected = (flags & METER_FLAG.disconnected) !== 0;
      const unassigned = (flags & METER_FLAG.unassigned) !== 0;
      const peak = d[o];
      channels.push({
        channel: c, peak, rms: d[o + 1],
        active: peak >= ACTIVE && !disconnected && !unassigned,
        clipped: (flags & METER_FLAG.clip) !== 0,
        muted: (flags & METER_FLAG.muted) !== 0, disconnected, unassigned,
      });
    }
    if (Atomics.load(this.control, guard) !== seq * 2) return null;
    this.lastSequence = seq;
    return {
      sequence: seq, sampleRate: this.ring.sampleRate, frameLength, endFrame, underruns,
      latencyMs: nowFrame === null ? null : Math.max(0, (nowFrame - endFrame) / this.ring.sampleRate * 1000),
      channels,
    };
  }
}
