/**
 * audioMONASTRY · V2StudioGraph (NEW-D4-1, „V2-Minimum hörbar“)
 * ================================================================
 * Vollständiger, backend-unabhängiger 10-Kanal-Mischpfad auf dem V2-AudioGraph:
 *   Source → Gain (dB) → StereoPan → MasterSum (linear, NaN-Guard) → Stereo
 * Realtime (AudioWorklet-Adapter) und Offline (Tests/Bounce) nutzen dieselbe
 * Struktur. Die Engine spiegelt ihren Zustand direkt in den V2-Graph
 * (`syncV2FromV1`-Brücke in `audioEngine`).
 * Cue/Main/Monitor-Parität inkl. MonitorRoutingPlan baut `V2MonitorGraph` auf.
 */
import { AudioGraph } from './AudioGraph';
import { GainNode, MasterSumNode, SourceNode, StereoPanNode } from './nodes/basicNodes';
import { DjChannelFilterNode } from './nodes/djChannelFilterNode';
import { DeskChannelEqNode } from './nodes/deskChannelEqNode';
import { v2GainDbToLinear } from './v2GainDb';
import type { IProcessingContext } from './types';

/**
 * RT-AUDIT-P2-021: EINZIGE Quelle der Leitungszahl (SSOT.md, Kapitel 2):
 * 1–8 = Klangquellen (Plugins), 9–16 = die acht Pultkanäle (Titel).
 * Keine zweite Kanalliste anlegen – alles leitet von hier ab.
 */
export const V2_CHANNELS = [
  'channel1', 'channel2', 'channel3', 'channel4', 'channel5', 'channel6', 'channel7', 'channel8',
  'channel9', 'channel10', 'channel11', 'channel12', 'channel13', 'channel14', 'channel15', 'channel16',
] as const;

/** Rollen des Schlagzeug-Musters auf fremden Bussen: ihre Stimmen klingen auf channel3 (drumsamplerMONK). */
export const DRUM_PATTERN_ROLES: ReadonlySet<V2Channel> = new Set<V2Channel>(['channel1', 'channel2', 'channel7', 'channel8']);
export type V2Channel = (typeof V2_CHANNELS)[number];

const SILENCE = (len: number): Float32Array => new Float32Array(len);

/**
 * Gemeinsamer Kanalzug von `V2StudioGraph` und `V2MonitorGraph`: beide bauen
 * dieselbe Kette (Source -> Gain (dB) -> StereoPan) auf und setzen sie ueber
 * dieselben Zugriffe. Quellen-, Gain- und Pan-Map samt Settern liegen deshalb
 * einmal hier; nur der Master-/Bus-Teil unterscheidet sich und bleibt im
 * jeweiligen Graphen.
 */
export abstract class V2ChannelStripGraph {
  readonly sources = new Map<V2Channel, SourceNode>();
  readonly gains = new Map<V2Channel, GainNode>();
  readonly pans = new Map<V2Channel, StereoPanNode>();
  /** mixerMONK: DJ-Kanalfilter (Mitte = Bypass) vor dem Fader. */
  readonly filters = new Map<V2Channel, DjChannelFilterNode>();
  /** mixerMONK: DJ-Kanal-EQ Hi/Mid/Low (Betreiber 2026-12-15) vor dem Kanalfilter. */
  readonly deskEqs = new Map<V2Channel, DeskChannelEqNode>();

  // RT-AUDIT-P0-007: Ein unbekannter Kanal (z. B. aus einer Port-Nachricht)
  // wird ignoriert. Vorher warf der `!`-Zugriff einen TypeError – im Render-
  // bzw. Nachrichtenpfad des Worklets genügte das, um die DAW stummzuschalten.
  setSourceBuffer(track: V2Channel, buffer: Float32Array[]): void {
    const source = this.sources.get(track);
    if (source) source.sourceBuffer = buffer;
  }

  setGainDb(track: V2Channel, db: number): void {
    this.gains.get(track)?.gain.setValue(v2GainDbToLinear(db));
  }

  setPan(track: V2Channel, pan: number): void {
    this.pans.get(track)?.pan.setValue(Math.max(-1, Math.min(1, pan)));
  }

  /** DJ-Kanalfilter: -1..1, Mitte = Bypass, links Tiefpass, rechts Hochpass. */
  setFilter(track: V2Channel, value: number): void {
    this.filters.get(track)?.setValue(value);
  }

  /** DJ-Kanal-EQ in dB (−26…+6, 0 = Bypass); Rechnung `src/core/mixer/deskChannel.ts`. */
  setChannelEq(track: V2Channel, low: number, mid: number, high: number): void {
    this.deskEqs.get(track)?.setGains(low, mid, high);
  }
}

export class V2StudioGraph extends V2ChannelStripGraph {
  readonly graph = new AudioGraph();
  readonly master = new MasterSumNode('master:sum', V2_CHANNELS.length);

  constructor(sampleRate = 48000, blockSize = 128) {
    super();
    this.graph.addNode(this.master);
    V2_CHANNELS.forEach((track, i) => {
      const source = new SourceNode(`source:${track}`, [SILENCE(blockSize)], sampleRate);
      const deskEq = new DeskChannelEqNode(`desk-eq:${track}`);
      const filter = new DjChannelFilterNode(`filter:${track}`);
      const gain = new GainNode(`gain:${track}`, 1);
      const pan = new StereoPanNode(`pan:${track}`, 0);
      this.graph.addNode(source);
      this.graph.addNode(deskEq);
      this.graph.addNode(filter);
      this.graph.addNode(gain);
      this.graph.addNode(pan);
      this.graph.connect(source.outputs[0], deskEq.inputs[0]);
      this.graph.connect(deskEq.outputs[0], filter.inputs[0]);
      this.graph.connect(filter.outputs[0], gain.inputs[0]);
      this.graph.connect(gain.outputs[0], pan.inputs[0]);
      this.graph.connect(pan.outputs[0], this.master.inputs[i]);
      this.sources.set(track, source);
      this.deskEqs.set(track, deskEq);
      this.filters.set(track, filter);
      this.gains.set(track, gain);
      this.pans.set(track, pan);
    });
    this.graph.compile();
  }

  setMasterGain(value: number): void {
    this.master.masterGain.setValue(Math.max(0, Math.min(2, value)));
  }

  /** Rendert genau einen Block (128 Samples Stereo) durch den V2-Graph. */
  render(ctx: IProcessingContext): Float32Array[] | null {
    this.graph.process(ctx);
    return this.master.outputs[0].buffer;
  }

  reset(): void {
    this.graph.reset();
  }
}
