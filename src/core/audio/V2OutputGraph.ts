/**
 * audioMONASTRY · V2OutputGraph (Phase 4 – Spatial-Bus/2.1-Mehrkanal in V2)
 * =========================================================================
 * Backend-unabhängiger Ausgangs-Graph für Master → Geräte-Layout:
 *
 *   stereo → StereoSum (2.0/Phantom)
 *   2.1    → Stereo21OutputNode (L/R + LFE, Linkwitz-Riley)
 *   N.x    → MultichannelBusNode (Stereo-Downmix mit konfigurierbaren Gewichten)
 *
 * Der Graph verarbeitet denselben `AudioGraph`-Plan wie Realtime/Offline und
 * erlaubt Layout-Wechsel ohne Browser-API. Er kann direkt hinter den
 * V2-Monitor-/Main-Bus gehängt oder als eigenständiger Test-/Render-Baustein
 * verwendet werden.
 *
 * Der Graph erhält bereits summiertes PCM. Quell-Taps und die Partition
 * für Spatial-Main liegen vor der Summe und gehören in den Quellgraphen.
 *
 * Geräte-Fähigkeit und Zuordnung (SP-P1-04): `setDevice` nimmt die gemeldete
 * Kanalzahl eines Ausgabegeräts und eine Zuordnung Layoutkanal → Gerätekanal.
 * `renderToDevice` kopiert jeden Layoutkanal in genau einen Gerätekanal (keine
 * Summierung, keine stille Abmischung); Layoutkanäle ohne Platz am Gerät werden
 * als `unmapped` gemeldet statt verschwiegen. `simulated` kennzeichnet
 * Loopback-/Fixture-Geräte – das ist KEINE Aussage über echte Hardware.
 * Reine Kopie, keine zusätzliche Latenz, keine Allokation pro Block.
 */
import { AudioGraph } from './AudioGraph';
import {
  MultichannelBusNode,
  SourceNode,
  Stereo21OutputNode,
  StereoSumNode,
} from './nodes/basicNodes';
import type { IAudioNode, IProcessingContext } from './types';
import { getOutputLayout } from '../spatial/layouts';
const STEREO_IDS = new Set(['stereo', '2.0']);

/** Ermittelt die Kanalzahl eines Ausgabe-Layouts (2.0/2.1/4.0/…). */
export function v2OutputChannelCount(layoutId: string): number {
  if (layoutId === '2.1') return 3;
  if (STEREO_IDS.has(layoutId)) return 2;
  return getOutputLayout(layoutId)?.channelCount ?? 2;
}

/** Gemeldete Fähigkeit eines Ausgabegeräts. */
export interface V2OutputDeviceCapability {
  id: string;
  /** Diskrete Ausgangskanäle laut Gerät/Treiber (nicht vermutet). */
  maxChannels: number;
  /** true = Loopback/Fixture/virtuell; nie als Hardwareausgang ausgeben. */
  simulated: boolean;
}

export interface V2DeviceMapping {
  deviceId: string;
  deviceChannels: number;
  simulated: boolean;
  /** Gerätekanal je Layoutkanal, `null` = kein Platz/abgewählt. */
  map: (number | null)[];
  /** Layoutkanäle ohne Gerätekanal (ehrlich gemeldet, nie heimlich abgemischt). */
  unmapped: number[];
}

/**
 * Zuordnung Layout → Gerät. Ohne Vorgabe Identität, soweit das Gerät reicht.
 * Ungültige oder doppelte Ziele werden verworfen (erstes Ziel gewinnt).
 */
export function resolveV2DeviceMapping(layoutChannels: number, cap: V2OutputDeviceCapability,
  requested?: readonly (number | null | undefined)[]): V2DeviceMapping {
  if (!Number.isSafeInteger(layoutChannels) || layoutChannels < 1 || layoutChannels > 64)
    throw new RangeError('Invalid layout channel count');
  if (!Number.isSafeInteger(cap.maxChannels) || cap.maxChannels < 1 || cap.maxChannels > 256)
    throw new RangeError('Invalid device channel count');
  const used = new Set<number>();
  const map: (number | null)[] = [];
  for (let c = 0; c < layoutChannels; c++) {
    const want = requested ? requested[c] : c;
    const ok = typeof want === 'number' && Number.isSafeInteger(want) && want >= 0 && want < cap.maxChannels && !used.has(want);
    if (ok) used.add(want as number);
    map.push(ok ? want as number : null);
  }
  return {
    deviceId: cap.id, deviceChannels: cap.maxChannels, simulated: cap.simulated === true, map,
    unmapped: map.flatMap((d, c) => (d === null ? [c] : [])),
  };
}

export class V2OutputGraph {
  readonly graph = new AudioGraph();
  private readonly source: SourceNode;
  private outputNode: IAudioNode | null = null;
  private currentLayoutId = 'stereo';
  private readonly sampleRate: number;
  /** RT-AUDIT-P0-002: festes Zwei-Element-Array für den Quell-Block (vorher
   * pro Block `[left, right]`); nur die Einträge werden gesetzt.
   */
  private readonly stereoInput: Float32Array[] = [new Float32Array(0), new Float32Array(0)];
  private device: V2DeviceMapping | null = null;
  private deviceCap: V2OutputDeviceCapability | null = null;
  private deviceRequest: (number | null)[] | undefined;
  /** Gerätekanal → Layoutkanal (−1 = still), bei `setDevice`/`setLayout` gebaut. */
  private deviceSource = new Int32Array(0);

  constructor(sampleRate = 48000) {
    this.sampleRate = sampleRate;
    this.source = new SourceNode('v2out:source', this.stereoInput, sampleRate);
    this.graph.addNode(this.source);
    this.setLayout('stereo');
  }

  get layoutId(): string {
    return this.currentLayoutId;
  }

  /** Übergibt den Stereo-Master-Block (planar) an den Ausgangs-Graph. */
  setInput(input: Float32Array[]): void {
    if (!input || input.length === 0) return;
    const left = input[0];
    this.setInputStereo(left, input[1] ?? left);
  }

  setInputStereo(left: Float32Array, right?: Float32Array | null): void {
    const block = this.stereoInput;
    block[0] = left;
    block[1] = right ?? left;
  }

  /** Wechselt das PCM-Ausgabe-Layout. Unbekannte Layouts fallen auf Stereo zurück. */
  setLayout(layoutId: string): void {
    const id = layoutId || 'stereo';
    if (id === this.currentLayoutId && this.outputNode) return;

    const count = v2OutputChannelCount(id);
    let next: IAudioNode;
    if (id === '2.1') {
      next = new Stereo21OutputNode('v2out:21', this.sampleRate, 90);
    } else if (count === 2) {
      next = new StereoSumNode('v2out:stereo', 1, 1, 2);
    } else {
      const multi = new MultichannelBusNode('v2out:spatial', count);
      multi.setChannelGains(Array.from({ length: count }, () => 1 / count));
      next = multi;
    }

    if (this.outputNode) this.graph.removeNode(this.outputNode);
    this.graph.addNode(next);
    this.graph.connect(this.source.outputs[0], next.inputs[0]);
    this.outputNode = next;
    this.currentLayoutId = id;
    if (this.deviceCap) this.applyDevice();
  }

  /** Ausgabegerät mit gemeldeter Kanalzahl und optionaler Zuordnung setzen (`null` = keins). */
  setDevice(cap: V2OutputDeviceCapability | null, map?: readonly (number | null)[]): V2DeviceMapping | null {
    this.deviceCap = cap;
    this.deviceRequest = map ? [...map] : undefined;
    if (!cap) { this.device = null; this.deviceSource = new Int32Array(0); return null; }
    return this.applyDevice();
  }

  get deviceMapping(): V2DeviceMapping | null { return this.device; }

  private applyDevice(): V2DeviceMapping {
    const cap = this.deviceCap!;
    const m = resolveV2DeviceMapping(v2OutputChannelCount(this.currentLayoutId), cap, this.deviceRequest);
    const src = new Int32Array(cap.maxChannels).fill(-1);
    m.map.forEach((d, c) => { if (d !== null) src[d] = c; });
    this.device = m; this.deviceSource = src;
    return m;
  }

  /**
   * Rendert einen Block und legt ihn auf die Gerätekanäle (`out.length` ≥
   * Gerätekanäle, jeder Puffer ≥ Blocklänge). Nicht zugeordnete Gerätekanäle = 0.
   */
  renderToDevice(ctx: IProcessingContext, out: readonly Float32Array[]): V2DeviceMapping | null {
    const layout = this.render(ctx);
    const src = this.deviceSource;
    if (!this.device) return null;
    for (let d = 0; d < src.length && d < out.length; d++) {
      const c = src[d], dst = out[d];
      const from = c >= 0 && layout ? layout[c] : null;
      if (from) { const n = Math.min(from.length, dst.length); dst.set(from.length === n ? from : from.subarray(0, n)); if (n < dst.length) dst.fill(0, n); }
      else dst.fill(0);
    }
    return this.device;
  }

  /** Setzt die Kanal-Gewichte eines Spatial-Busses (nur bei Mehrkanal-Layouts). */
  setSpatialWeights(weights: readonly number[]): void {
    if (this.outputNode instanceof MultichannelBusNode) {
      this.outputNode.setChannelGains(weights);
    }
  }

  /** Verarbeitet einen Block und liefert das Layout-konforme Ausgangssignal. */
  render(ctx: IProcessingContext): Float32Array[] | null {
    this.graph.process(ctx);
    return this.outputNode?.outputs[0]?.buffer ?? null;
  }

  reset(): void {
    this.graph.reset();
  }
}
