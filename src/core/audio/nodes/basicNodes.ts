/**
 * audioMONASTRY · Backend-unabhängige Basis-Audio-Nodes (Phase 1, Schritt 2)
 * ===========================================================================
 * Gain/Pan/EQ-Kette als reine IAudioNode-Implementierungen ohne WebAudio.
 */
import { AudioParameter, AudioPort } from '../AudioGraph';
import { ensureBufferSet, isSilent, SilenceBuffer } from '../PortBuffers';
import { Stereo21Crossover } from '../../output/crossover';
import type { IAudioNode, IProcessingContext } from '../types';
import { panGainLeft, panGainRight } from '../../mixer/panLaw';

/**
 * Wiederverwendetes Ergebnis von `prepareProcess()` (RT-AUDIT-P0-002: vorher
 * ein neues Objekt-Literal pro Block und Node).
 */
export interface ProcessBlock {
  input: Float32Array[];
  out: Float32Array[];
  len: number;
  sr: number;
}

const NO_CHANNELS: Float32Array[] = [];

export abstract class BaseNode implements IAudioNode {
  readonly inputs: AudioPort[];
  readonly outputs: AudioPort[];
  readonly parameters: AudioParameter[];
  /** RT-AUDIT-P0-002: EIN fester Puffersatz je Ausgangsport. */
  private readonly portBuffers: (Float32Array[] | null)[];
  private readonly block: ProcessBlock = { input: NO_CHANNELS, out: NO_CHANNELS, len: 0, sr: 0 };
  /** Vorallokierte Stille für fehlende Eingangskanäle (statt `?? new Float32Array(len)`). */
  protected readonly silence = new SilenceBuffer();

  constructor(public readonly id: string, public readonly type: string, inputs = 1, outputs = 1) {
    this.inputs = Array.from({ length: inputs }, (_, i) => new AudioPort(this, 'input', `${id}:in${i}`));
    this.outputs = Array.from({ length: outputs }, (_, i) => new AudioPort(this, 'output', `${id}:out${i}`));
    this.parameters = [];
    this.portBuffers = Array.from({ length: outputs }, () => null);
  }

  /**
   * RT-AUDIT-P0-002: Fester Puffersatz des Ausgangsports `port`. Wird nur bei
   * geänderter Kanalzahl/Länge neu angelegt (dann genullt), sonst ist es jeden
   * Block derselbe Satz – mit dem Inhalt des Vorblocks. Der Node muss daher
   * jedes ausgegebene Sample schreiben (oder bewusst leeren).
   */
  protected ensureOutput(channels: number, length: number, port = 0): Float32Array[] {
    const current = this.portBuffers[port];
    const next = ensureBufferSet(current, channels, length);
    if (next !== current) this.portBuffers[port] = next;
    return next;
  }

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- bewusst beibehalten (Runde 3)
  protected inputBuffer(ctx: IProcessingContext): Float32Array[] | null {
    return this.inputs[0]?.connections[0]?.buffer ?? null;
  }

  /**
   * Parameter eines Nodes per ID (Vertrag von `AutomatableV2Node`). Jeder Node
   * fuehrt seine Parameter in `this.parameters`; die Suche liegt deshalb einmal
   * in der Basisklasse statt siebenmal wortgleich in den einzelnen Nodes.
   * `ParametricEqNode` ueberschreibt sie bewusst (Bänder in einer Map).
   */
  getParameter(paramId: string): AudioParameter | undefined {
    return this.parameters.find((p) => p.id === paramId);
  }

  /**
   * Gemeinsamer Einstieg der Verarbeitung: Eingang pruefen, Ausgang als Kopie
   * anlegen, Blocklaenge und Sample-Rate bestimmen. Gibt `null`, wenn kein
   * Eingang anliegt - der Ausgang ist dann bereits geleert.
   */
  protected prepareProcess(ctx: IProcessingContext): ProcessBlock | null {
    const input = this.inputBuffer(ctx);
    if (!input) {
      this.outputs[0].buffer = null;
      return null;
    }
    const len = input[0]?.length ?? ctx.bufferSize;
    const block = this.block;
    block.input = input;
    block.out = copyInput(input, len, this.ensureOutput(Math.max(1, input.length), len));
    block.len = len;
    block.sr = ctx.sampleRate;
    return block;
  }

  abstract process(ctx: IProcessingContext): void;
  reset(): void { /* Parameter zurücksetzen */ }
}

/**
 * Kopiert den Eingang in den festen Port-Puffer `out` (gemeinsam fuer alle
 * Nodes). Auch Bypass-Pfade geben damit immer den EIGENEN Puffer aus, nie den
 * Eingang (Fan-out-sicher). Kanaele/Samples ohne Eingang werden geleert, damit
 * kein Inhalt des Vorblocks stehen bleibt.
 */
function copyInput(input: Float32Array[], len: number, out: Float32Array[]): Float32Array[] {
  for (let ch = 0; ch < out.length; ch++) {
    const src = ch < input.length ? input[ch] : undefined;
    const dst = out[ch];
    if (!src) {
      dst.fill(0);
      continue;
    }
    dst.set(src);
    if (src.length < len) dst.fill(0, src.length);
  }
  return out;
}

/** Statische Quelle (z.B. Sample/Pattern). */
export class SourceNode extends BaseNode {
  constructor(id: string, public sourceBuffer: Float32Array[], public readonly sourceSampleRate = 48000) {
    super(id, 'source', 0, 1);
  }

  process(ctx: IProcessingContext): void {
    const len = this.sourceBuffer[0]?.length ?? ctx.bufferSize;
    const out = copyInput(this.sourceBuffer, len, this.ensureOutput(this.sourceBuffer.length, len));
    this.outputs[0].buffer = out;
  }
}

export class GainNode extends BaseNode {
  readonly gain: AudioParameter;

  constructor(id: string, gain = 1) {
    super(id, 'gain', 1, 1);
    this.gain = new AudioParameter('gain', 0, 4, gain);
    this.parameters.push(this.gain);
  }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(input.length, len);
    // RT-AUDIT-P2-016: Gain pro Sample geglättet (One-Pole, 10 ms) – ein
    // Parameterwechsel springt nicht mehr blockweise (Zipper-Geräusch).
    const fixed = this.gain.settled(ctx.sampleRate);
    if (Number.isFinite(fixed)) {
      for (let ch = 0; ch < input.length; ch++) {
        const src = input[ch], dst = out[ch];
        for (let i = 0; i < len; i++) dst[i] = src[i] * fixed;
      }
      this.outputs[0].buffer = out;
      return;
    }
    for (let i = 0; i < len; i++) {
      const g = this.gain.nextSmoothed(ctx.sampleRate);
      for (let ch = 0; ch < input.length; ch++) out[ch][i] = input[ch][i] * g;
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.gain.reset();
    this.outputs[0].buffer = null;
  }
}

export class StereoPanNode extends BaseNode {
  readonly pan: AudioParameter;
  /** 'equal-power' (Standard, Studio-Graphen) oder 'balance' (Backend-Main-Gesetz, `panLaw.ts`). */
  readonly law: 'equal-power' | 'balance';

  constructor(id: string, pan = 0, law: 'equal-power' | 'balance' = 'equal-power') {
    super(id, 'pan', 1, 1);
    this.law = law;
    this.pan = new AudioParameter('pan', -1, 1, pan);
    this.parameters.push(this.pan);
  }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(Math.max(2, input.length), len);
    const p = Math.max(-1, Math.min(1, this.pan.getValueAtTime(ctx.currentTime)));
    const theta = (p + 1) * Math.PI / 4;
    const lg = this.law === 'balance' ? panGainLeft(p) : Math.cos(theta);
    const rg = this.law === 'balance' ? panGainRight(p) : Math.sin(theta);
    const left = input[0] ?? this.silence.get(len);
    const right = input[1] ?? input[0] ?? this.silence.get(len);
    // Kanaele ab 2 bleiben (wie frueher beim frischen Pool-Puffer) still.
    for (let ch = 2; ch < out.length; ch++) out[ch].fill(0);
    for (let i = 0; i < len; i++) {
      out[0][i] = left[i] * lg;
      out[1][i] = right[i] * rg;
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.pan.reset();
    this.outputs[0].buffer = null;
  }
}

/** Einfacher 3-Band-EQ (Gain pro Band, lineare Mischung – kein Biquad). */
export class ThreeBandEqNode extends BaseNode {
  readonly lowGain: AudioParameter;
  readonly midGain: AudioParameter;
  readonly highGain: AudioParameter;

  constructor(id: string, low = 0, mid = 0, high = 0) {
    super(id, 'eq3', 1, 1);
    this.lowGain = new AudioParameter('low', -24, 24, low);
    this.midGain = new AudioParameter('mid', -24, 24, mid);
    this.highGain = new AudioParameter('high', -24, 24, high);
    this.parameters.push(this.lowGain, this.midGain, this.highGain);
  }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(input.length, len);
    const lo = Math.pow(10, this.lowGain.getValueAtTime(ctx.currentTime) / 20);
    const mid = Math.pow(10, this.midGain.getValueAtTime(ctx.currentTime) / 20);
    const hi = Math.pow(10, this.highGain.getValueAtTime(ctx.currentTime) / 20);
    for (let ch = 0; ch < input.length; ch++) {
      for (let i = 0; i < len; i++) {
        // Vereinfachte Spektralgewichtung: Bänder über gleitenden Mittelwert trennen.
        out[ch][i] = input[ch][i] * ((lo + mid + hi) / 3);
      }
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.lowGain.reset();
    this.midGain.reset();
    this.highGain.reset();
    this.outputs[0].buffer = null;
  }
}

/** Master-Summe: N Eingänge → Stereo-Ausgang (linear, NaN/Inf-sicher; RT-AUDIT-P0-004). */
export class MasterSumNode extends BaseNode {
  readonly masterGain: AudioParameter;

  constructor(id: string, inputs = 8) {
    super(id, 'master', inputs, 1);
    this.masterGain = new AudioParameter('masterGain', 0, 2, 1);
    this.parameters.push(this.masterGain);
  }

  process(ctx: IProcessingContext): void {
    const len = ctx.bufferSize;
    const out = this.ensureOutput(2, len);
    out[0].fill(0);
    out[1].fill(0);
    const g = this.masterGain.getValueAtTime(ctx.currentTime);
    for (let n = 0; n < this.inputs.length; n++) {
      const src = this.inputs[n].connections[0]?.buffer;
      if (!src) continue;
      const left = src[0];
      const right = src[1] ?? src[0];
      if (!left || (isSilent(left, len) && isSilent(right, len))) continue;
      for (let i = 0; i < len; i++) {
        out[0][i] += left[i] * g;
        out[1][i] += (right[i] ?? left[i]) * g;
      }
    }
    // P0-4/AM-E1-7: NaN/Inf-Guards. RT-AUDIT-P0-004: KEIN Soft-Clip mehr – die
    // Summe ist linear (vorher `tanh(v) * 0.98` auf jedes Signal: 0,13 % THD
    // schon bei −18 dBFS, −0,18 dB Pegelverlust). Pegelschutz macht allein der
    // Lookahead-Limiter im MasteringNode (mit harter Sicherung ±ceiling).
    for (let ch = 0; ch < 2; ch++) {
      const o = out[ch];
      for (let i = 0; i < len; i++) {
        if (!Number.isFinite(o[i])) o[i] = 0;
      }
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.masterGain.reset();
    this.outputs[0].buffer = null;
  }
}

/**
 * Summen-/Bus-Knoten für den V2-Routing-Pfad (Phase 4).
 * Summiert N Eingänge auf `outputChannels` planare Kanäle. Mono-Quellen werden
 * auf alle Zielkanäle dupliziert, damit Cue-Bus und Monitor-Mischung ohne
 * Channel-Splitter/merger auskommen.
 */
export class StereoSumNode extends BaseNode {
  readonly gain: AudioParameter;

  constructor(id: string, inputs = 1, gain = 1, public readonly outputChannels = 2) {
    super(id, 'sum', inputs, 1);
    this.gain = new AudioParameter(`${id}:gain`, 0, 4, gain);
    this.parameters.push(this.gain);
  }

  process(ctx: IProcessingContext): void {
    const len = ctx.bufferSize;
    const out = this.ensureOutput(this.outputChannels, len);
    for (let ch = 0; ch < out.length; ch++) out[ch].fill(0);
    const g = this.gain.getValueAtTime(ctx.currentTime);
    for (let n = 0; n < this.inputs.length; n++) {
      const src = this.inputs[n].connections[0]?.buffer;
      if (!src || src.length === 0) continue;
      for (let ch = 0; ch < this.outputChannels; ch++) {
        const srcCh = src[Math.min(ch, src.length - 1)] ?? src[0];
        if (!srcCh || isSilent(srcCh, len)) continue;
        for (let i = 0; i < len; i++) out[ch][i] += srcCh[i] * g;
      }
    }
    // NaN/Inf-Schutz analog MasterSumNode – ein defekter Input darf den Bus nicht kippen.
    for (let c = 0; c < out.length; c++) {
      const ch = out[c];
      for (let i = 0; i < len; i++) {
        const v = ch[i];
        if (!Number.isFinite(v)) ch[i] = 0;
      }
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.gain.reset();
    this.outputs[0].buffer = null;
  }
}

/**
 * 2.1-Master-Ausgangs-Knoten (Phase 4): Stereo-Eingang → L/R/LFE.
 * Nutzt denselben Linkwitz-Riley-Crossover wie der V1-Pfad (`core/output`).
 */
export class Stereo21OutputNode extends BaseNode {
  private readonly crossover: Stereo21Crossover;

  constructor(id: string, sampleRate = 48000, crossoverHz = 90) {
    super(id, 'stereo21', 1, 1);
    this.crossover = new Stereo21Crossover(sampleRate, crossoverHz, '2.1');
  }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) {
      this.outputs[0].buffer = null;
      return;
    }
    const len = input[0]?.length ?? ctx.bufferSize;
    const left = input[0] ?? this.silence.get(len);
    const right = input[1] ?? left;
    // RT-AUDIT-P0-002: Crossover schreibt in den festen L/R/LFE-Port-Puffer
    // (vorher 3 neue Arrays + Ergebnisobjekt + Array-Literal pro Block).
    const out = this.ensureOutput(3, Math.min(left.length, right.length));
    this.crossover.processInto(left, right, out[0], out[1], out[2]);
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.crossover.reset();
    this.outputs[0].buffer = null;
  }
}

/**
 * Mehrkanal-Spatial-Bus-Knoten (Phase 4): nimmt einen Stereo-Master entgegen
 * und verteilt den Mono-Anteil (L+R)/2 über frei konfigurierbare Kanal-Gewichte
 * auf N Ausgangskanäle. Das entspricht dem V1-Spatial-Bus-Modell
 * (`buildSpatialBus`) – backend-unabhängig und deterministisch.
 */
export class MultichannelBusNode extends BaseNode {
  readonly channelGains: AudioParameter[] = [];

  constructor(id: string, outputChannels: number) {
    super(id, 'multichannel', 1, 1);
    for (let i = 0; i < outputChannels; i++) {
      const p = new AudioParameter(`${id}:out${i}`, 0, 2, 0);
      this.channelGains.push(p);
      this.parameters.push(p);
    }
  }

  setChannelGain(channel: number, value: number): void {
    const p = this.channelGains[channel];
    if (p) p.setValue(Math.max(0, Math.min(2, value)));
  }

  setChannelGains(weights: readonly number[]): void {
    for (let i = 0; i < this.channelGains.length; i++) this.setChannelGain(i, weights[i] ?? 0);
  }

  get outputChannels(): number {
    return this.channelGains.length;
  }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) {
      this.outputs[0].buffer = null;
      return;
    }
    const len = input[0]?.length ?? ctx.bufferSize;
    const left = input[0] ?? this.silence.get(len);
    const right = input[1] ?? left;
    const out = this.ensureOutput(this.outputChannels, len);
    for (let ch = 0; ch < out.length; ch++) out[ch].fill(0);
    for (let i = 0; i < len; i++) {
      const mono = (left[i] + right[i]) * 0.5;
      for (let ch = 0; ch < this.outputChannels; ch++) {
        out[ch][i] = mono * this.channelGains[ch].getValueAtTime(ctx.currentTime);
      }
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    for (const p of this.channelGains) p.reset();
    this.outputs[0].buffer = null;
  }
}

;
