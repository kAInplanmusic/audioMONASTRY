/**
 * spatialMONK · interne `VirtualSpatialOutput` (TODO 5.1, Standardausgang).
 *
 * Volle 12/16/24/32-Satelliten-PCM-Frames plus Subs gemäß Raumplan – ohne
 * OS-Gerät, Treiber oder Installation. Sitzt im Monitor-Worklet hinter dem
 * Spatial-Bus: Eingang sind die logischen Busskanäle (Mute/Solo-Rampe des
 * Busses bereits enthalten). Die Ausgabe wendet zusätzlich die Mute/Solo-Maske
 * (eigene 10-ms-Rampe) und das `deviceMap`-Routing
 * (`resolveRoomOutputRouting`) an. Ergebnis:
 *  - `logical`: gegatete Satellitenframes in Busskanal-Reihenfolge (Messpunkt
 *    für `postRouterMeter`; nicht ausgegebene Kanäle = 0),
 *  - `device`: Gerätekanäle `0..satellites-1` (Routing), danach die Subs.
 * Ein Abgriff legt `device` in einen vorbelegten Ring (SharedArrayBuffer;
 * ohne SAB ein lokaler Ring, den der Haupt-Thread per Nachricht abholt).
 *
 * Ausgangslayout explizit (SP-P1-03): Gerätekanal d < satellites trägt genau
 * einen Busskanal (keine Summierung, eigener Puffer je Kanal), danach SUB01..
 * (`virtualSpatialOutputLayout`).
 *
 * Bass-Management (SP-P1-05), nur mit Subs: Satelliten-Gerätekanäle laufen
 * durch einen LR4-Hochpass (80 Hz), jeder Sub bekommt den LR4-Tiefpass der
 * Summe SEINER Satelliten (`setSubAssignment`, Standard: rechte/linke Hälfte).
 * Satelliten + Subs summieren pegelneutral (Allpass, `bassManagement.ts`).
 * `logical` bleibt vollbandig (Meter/Binaural unverändert). IIR ohne
 * Vorschau ⇒ keine zusätzliche PDC.
 *
 * Ehrlich: virtuell, KEIN Hardwareausgang, keine Einmessung der Subs.
 * Keine Allokation in `process`.
 */
import { CHANNEL_GAIN_RAMP_MS, SPATIAL_MAX_SATELLITES, SPATIAL_MAX_SUBS } from './roomMonitorPlan';
import type { RoomOutputRouting } from './outputAdapter';
import { defaultSubAssignment, Lr4Filter, SPATIAL_CROSSOVER_HZ } from './bassManagement';

export const VSO_BLOCK = 128;
export const VSO_RING_SLOTS = 64;
export const VSO_CROSSOVER_HZ = SPATIAL_CROSSOVER_HZ;
const CONTROL_LEN = 2; // [0] geschriebene Blöcke, [1] Generation
const VALID_SATS = [12, 16, 24, 32];

export interface VirtualSpatialOutputRingShared {
  control: SharedArrayBuffer | ArrayBuffer;
  /** Float32: slots × deviceChannels × VSO_BLOCK. */
  data: SharedArrayBuffer | ArrayBuffer;
  /** Float64: Sample-Zeit nach dem Block je Slot. */
  frames: SharedArrayBuffer | ArrayBuffer;
  satellites: number;
  subs: number;
  deviceChannels: number;
  sampleRate: number;
  slots: number;
  shared: boolean;
}

export function createVirtualSpatialOutputRing(satellites: number, subs: number, sampleRate: number,
  shared = typeof SharedArrayBuffer !== 'undefined', slots = VSO_RING_SLOTS): VirtualSpatialOutputRingShared {
  if (!VALID_SATS.includes(satellites) || satellites > SPATIAL_MAX_SATELLITES) throw new RangeError('Invalid satellite count');
  if (!Number.isSafeInteger(subs) || subs < 0 || subs > SPATIAL_MAX_SUBS) throw new RangeError('Invalid sub count');
  if (!(sampleRate >= 8000 && sampleRate <= 192000)) throw new RangeError('Invalid sample rate');
  if (!Number.isSafeInteger(slots) || slots < 2 || slots > 1024) throw new RangeError('Invalid slot count');
  const Buf = shared ? SharedArrayBuffer : ArrayBuffer;
  const deviceChannels = satellites + subs;
  return {
    control: new Buf(CONTROL_LEN * 4),
    data: new Buf(slots * deviceChannels * VSO_BLOCK * 4),
    frames: new Buf(slots * 8),
    satellites, subs, deviceChannels, sampleRate, slots, shared,
  };
}

function ringViews(r: VirtualSpatialOutputRingShared) {
  if (r.deviceChannels !== r.satellites + r.subs ||
    r.control.byteLength !== CONTROL_LEN * 4 ||
    r.data.byteLength !== r.slots * r.deviceChannels * VSO_BLOCK * 4 ||
    r.frames.byteLength !== r.slots * 8) throw new RangeError('Invalid virtual output ring');
  return { control: new Int32Array(r.control), data: new Float32Array(r.data), frames: new Float64Array(r.frames) };
}

/** Audio-Thread-Seite. Alle Puffer im Konstruktor; `process` allokiert nicht. */
export class VirtualSpatialOutputWriter {
  readonly satellites: number;
  readonly subs: number;
  readonly deviceChannels: number;
  /** Gegatete Satellitenframes (Busskanal-Reihenfolge) des letzten Blocks. */
  readonly logical: Float32Array[];
  /** Gerätekanäle des letzten Blocks (Routing + Subs). */
  readonly device: Float32Array[];
  private readonly control: Int32Array;
  private readonly data: Float32Array;
  private readonly frameTimes: Float64Array;
  private readonly slots: number;
  /** Gerätekanal je Busskanal, -1 = nicht ausgegeben. */
  private readonly route: Int32Array;
  private readonly target: Float32Array;
  private readonly gain: Float32Array;
  private readonly rampStep: number;
  private readonly satHp: Lr4Filter[];
  private readonly subLp: Lr4Filter[];
  private readonly subSum: Float32Array[];
  /** Sub-Index je Busskanal. */
  private readonly subOf: Int32Array;
  private written = 0;
  constructor(ring: VirtualSpatialOutputRingShared) {
    const v = ringViews(ring);
    this.satellites = ring.satellites; this.subs = ring.subs; this.deviceChannels = ring.deviceChannels;
    this.control = v.control; this.data = v.data; this.frameTimes = v.frames; this.slots = ring.slots;
    this.logical = Array.from({ length: ring.satellites }, () => new Float32Array(VSO_BLOCK));
    this.device = Array.from({ length: ring.deviceChannels }, () => new Float32Array(VSO_BLOCK));
    this.route = new Int32Array(ring.satellites);
    for (let i = 0; i < ring.satellites; i++) this.route[i] = i;
    this.target = new Float32Array(ring.satellites).fill(1);
    this.gain = new Float32Array(ring.satellites).fill(1);
    this.rampStep = 1 / Math.max(1, Math.round(ring.sampleRate * CHANNEL_GAIN_RAMP_MS / 1000));
    const bm = ring.subs > 0;
    this.satHp = bm ? Array.from({ length: ring.satellites }, () => new Lr4Filter(ring.sampleRate, 'highpass')) : [];
    this.subLp = Array.from({ length: ring.subs }, () => new Lr4Filter(ring.sampleRate, 'lowpass'));
    this.subSum = Array.from({ length: ring.subs }, () => new Float32Array(VSO_BLOCK));
    this.subOf = Int32Array.from(defaultSubAssignment(ring.satellites, ring.subs));
    this.written = Atomics.load(this.control, 0);
  }
  /** Nachricht vom Haupt-Thread: Routing aus `resolveRoomOutputRouting`. */
  setRouting(channelMap: readonly (number | null)[]): void {
    for (let i = 0; i < this.satellites; i++) {
      const d = channelMap[i];
      this.route[i] = typeof d === 'number' && Number.isSafeInteger(d) && d >= 0 && d < this.satellites ? d : -1;
    }
    // Doppelte Ziele nie summieren: nur das erste behält den Kanal.
    for (let i = 0; i < this.satellites; i++) for (let j = 0; j < i; j++)
      if (this.route[i] >= 0 && this.route[i] === this.route[j]) { this.route[i] = -1; break; }
  }
  /** Nachricht vom Haupt-Thread: Mute/Solo als Gate (0 = stumm), Rampe im Render. */
  setChannelGates(gains: readonly number[]): void {
    for (let i = 0; i < this.satellites; i++) {
      const g = gains[i];
      this.target[i] = typeof g === 'number' && !(g > 0) ? 0 : 1;
    }
  }
  /** Nachricht vom Haupt-Thread: Sub je Busskanal (`subAssignmentForPlan`). Ungültig ⇒ Standard. */
  setSubAssignment(subOf: readonly number[]): void {
    if (this.subs === 0) return;
    const def = defaultSubAssignment(this.satellites, this.subs);
    for (let i = 0; i < this.satellites; i++) {
      const k = subOf[i];
      this.subOf[i] = typeof k === 'number' && Number.isSafeInteger(k) && k >= 0 && k < this.subs ? k : def[i];
    }
  }
  reset(): void {
    this.gain.set(this.target);
    for (const f of this.satHp) f.reset();
    for (const f of this.subLp) f.reset();
  }
  /** Ein 128er-Block logischer Busskanäle. Keine Allokation. */
  process(input: readonly (Float32Array | null | undefined)[], endFrame: number): void {
    const n = this.satellites, step = this.rampStep;
    for (let d = 0; d < this.deviceChannels; d++) this.device[d].fill(0);
    for (let c = 0; c < n; c++) {
      const src = input[c], out = this.logical[c];
      const dest = this.route[c];
      let g = this.gain[c];
      const t = this.target[c];
      if (!src || src.length < VSO_BLOCK || dest < 0) {
        out.fill(0);
        g = t; // ohne Ausgabe kein Rampenzustand
      } else {
        for (let i = 0; i < VSO_BLOCK; i++) {
          if (g < t) { g += step; if (g > t) g = t; } else if (g > t) { g -= step; if (g < t) g = t; }
          const x = src[i];
          out[i] = (x === x && x !== Infinity && x !== -Infinity ? x : 0) * g;
        }
        if (this.subs > 0) {
          const acc = this.subSum[this.subOf[c]];
          for (let i = 0; i < VSO_BLOCK; i++) acc[i] += out[i];
          this.satHp[c].process(out, this.device[dest], VSO_BLOCK);
        } else this.device[dest].set(out);
      }
      this.gain[c] = g;
    }
    for (let k = 0; k < this.subs; k++) {
      // Getrennte Subs: eigener Tiefpass, eigene Summe; danach Summe leeren.
      this.subLp[k].process(this.subSum[k], this.device[n + k], VSO_BLOCK);
      this.subSum[k].fill(0);
    }
    const seq = this.written;
    const slot = seq % this.slots;
    const base = slot * this.deviceChannels * VSO_BLOCK;
    for (let d = 0; d < this.deviceChannels; d++) this.data.set(this.device[d], base + d * VSO_BLOCK);
    this.frameTimes[slot] = endFrame;
    this.written = seq + 1;
    Atomics.store(this.control, 0, this.written);
  }
  /** Ohne SAB: ausstehende Slots kopieren (nur im Nachrichten-Handler, nie in process). */
  exportSince(from: number): { written: number; first: number; data: Float32Array; frames: Float64Array } {
    const written = this.written;
    const first = Math.max(from, written - this.slots + 1, 0);
    const count = Math.max(0, written - first);
    const stride = this.deviceChannels * VSO_BLOCK;
    const data = new Float32Array(count * stride), frames = new Float64Array(count);
    for (let k = 0; k < count; k++) {
      const slot = (first + k) % this.slots;
      data.set(this.data.subarray(slot * stride, slot * stride + stride), k * stride);
      frames[k] = this.frameTimes[slot];
    }
    return { written, first, data, frames };
  }
}

export interface VirtualSpatialOutputBlock {
  /** Laufende Blocknummer. */
  sequence: number;
  endFrame: number;
  /** Planar: `deviceChannels` Kanäle × 128 Samples (Ansicht, nur im Callback gültig). */
  channels: readonly Float32Array[];
}
export type VirtualSpatialOutputConsumer = (block: VirtualSpatialOutputBlock) => void;

/** Haupt-Thread-Leser des SAB-Rings bzw. der Nachrichten-Pakete. Puffer vorbelegt. */
export class VirtualSpatialOutputReader {
  readonly deviceChannels: number;
  private readonly scratch: Float32Array[];
  private lastRead: number;
  private dropped = 0;
  private readonly views: ReturnType<typeof ringViews> | null;
  constructor(private readonly ring: VirtualSpatialOutputRingShared) {
    this.deviceChannels = ring.deviceChannels;
    this.scratch = Array.from({ length: ring.deviceChannels }, () => new Float32Array(VSO_BLOCK));
    this.views = ring.shared ? ringViews(ring) : null;
    this.lastRead = this.views ? Atomics.load(this.views.control, 0) : 0;
  }
  get droppedBlocks(): number { return this.dropped; }
  get position(): number { return this.lastRead; }
  /** SAB-Pfad: alle neuen Blöcke an `consumer`. Überholte Blöcke werden gezählt, nie halb geliefert. */
  drain(consumer: VirtualSpatialOutputConsumer): number {
    const v = this.views;
    if (!v) return 0;
    const written = Atomics.load(v.control, 0);
    let seq = this.lastRead;
    if (written - seq > this.ring.slots - 1) { this.dropped += written - seq - (this.ring.slots - 1); seq = written - (this.ring.slots - 1); }
    let delivered = 0;
    const stride = this.deviceChannels * VSO_BLOCK;
    for (; seq < written; seq++) {
      const slot = seq % this.ring.slots, base = slot * stride;
      for (let d = 0; d < this.deviceChannels; d++)
        this.scratch[d].set(v.data.subarray(base + d * VSO_BLOCK, base + d * VSO_BLOCK + VSO_BLOCK));
      const endFrame = v.frames[slot];
      // Seqlock-Ersatz: wurde der Slot während des Kopierens überschrieben, verwerfen.
      if (Atomics.load(v.control, 0) - seq >= this.ring.slots) { this.dropped++; continue; }
      consumer({ sequence: seq, endFrame, channels: this.scratch });
      delivered++;
    }
    this.lastRead = written;
    return delivered;
  }
  /** Nachrichten-Pfad (ohne SAB): Paket aus `exportSince`. */
  ingest(packet: { written: number; first: number; data: Float32Array; frames: Float64Array },
    consumer: VirtualSpatialOutputConsumer): number {
    const stride = this.deviceChannels * VSO_BLOCK;
    if (packet.data.length !== packet.frames.length * stride) throw new RangeError('Invalid virtual output packet');
    if (packet.first > this.lastRead) this.dropped += packet.first - this.lastRead;
    let delivered = 0;
    for (let k = 0; k < packet.frames.length; k++) {
      const seq = packet.first + k;
      if (seq < this.lastRead) continue;
      for (let d = 0; d < this.deviceChannels; d++)
        this.scratch[d].set(packet.data.subarray(k * stride + d * VSO_BLOCK, k * stride + d * VSO_BLOCK + VSO_BLOCK));
      consumer({ sequence: seq, endFrame: packet.frames[k], channels: this.scratch });
      delivered++;
    }
    this.lastRead = Math.max(this.lastRead, packet.written);
    return delivered;
  }
}

/** Routing des Raums auf das Busskanal-Raster (Gerätekanäle 0..satellites-1). */
export function virtualOutputRouting(routing: Pick<RoomOutputRouting, 'channelMap'>, satellites: number): (number | null)[] {
  return Array.from({ length: satellites }, (_, i) => {
    const d = routing.channelMap[i];
    return typeof d === 'number' && d >= 0 && d < satellites ? d : null;
  });
}

/** Explizites Ausgangslayout: Gerätekanal → logischer Kanal (SAT01.., SUB01..). */
export function virtualSpatialOutputLayout(satellites: number, subs: number): { device: number; label: string; role: 'satellite' | 'subwoofer' }[] {
  const pad = (k: number) => String(k).padStart(2, '0');
  return [
    ...Array.from({ length: satellites }, (_, i) => ({ device: i, label: `SAT${pad(i + 1)}`, role: 'satellite' as const })),
    ...Array.from({ length: subs }, (_, k) => ({ device: satellites + k, label: `SUB${pad(k + 1)}`, role: 'subwoofer' as const })),
  ];
}

/** Anzeige-Text: ehrlich virtuell. */
export function virtualSpatialOutputLabel(satellites: number, subs: number): string {
  const bm = subs ? `, Bass-Management LR4 ${VSO_CROSSOVER_HZ} Hz` : '';
  return `Spatial-Ausgang: virtuell ${satellites}${subs ? `+${subs} Sub` : ''} Kanäle (Gerätekanäle 1–${satellites + subs}${bm}) – simuliert, kein Hardwareausgang`;
}
