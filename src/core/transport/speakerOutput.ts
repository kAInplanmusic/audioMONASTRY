import { addVerifiedModule } from '../audio/workletIntegrity';
import { decodeFir, resampleFir, type FirData } from '../dsp/firImport';
import { SPEAKER_MAX_CHANNELS, speakerFirIds, speakerSettings } from '../dsp/speakerSettings';
import { linearPhaseTaps } from '../dsp/crossover';

export type SpeakerMessage = { type: 'speaker-output'; settings: unknown } | { type: 'speaker-fir'; id: string; data: string };
export interface SpeakerStatus { on: boolean; configured: number; outputs: number; latencyMs: number; notice: string | null }

/**
 * Lautsprecher-Ausgang am PA-Gerät: hängt den `speaker-processor` zwischen Main und Gerät.
 * Ist er eingeschaltet, aber noch nicht bereit (Worklet lädt, FIR-Datei unterwegs, Fehler), bleibt
 * der Ausgang still: ungefilterter Ton könnte Hochtöner beschädigen.
 */
export class SpeakerOutput {
  private settings: unknown = null;
  private readonly files = new Map<string, FirData>();
  private context: AudioContext | null = null;
  private input: GainNode | null = null;
  private node: Promise<AudioWorkletNode> | null = null;
  private route: 'none' | 'direct' | 'speakers' = 'none';
  private posted = new Set<string>();
  private notice: string | null = null;
  constructor(private readonly onStatus: (status: SpeakerStatus) => void = () => {}) {}

  receive(message: SpeakerMessage): void {
    if (message.type === 'speaker-output') this.settings = message.settings;
    else {
      try { this.files.set(message.id, decodeFir(message.data)); }
      catch { this.notice = 'FIR-Datei ist beschädigt. Der Ausgang bleibt still.'; this.report(); return; }
    }
    void this.apply();
  }

  /** Ziel für den Ton des Main; vor dem ersten Paket aufrufen. */
  attach(context: AudioContext): AudioNode {
    if (this.context !== context || !this.input) {
      this.context = context; this.input = context.createGain(); this.node = null; this.route = 'none'; this.posted = new Set();
      void this.apply();
    }
    return this.input;
  }

  private outputs(context: AudioContext): number { return Math.max(2, Math.min(SPEAKER_MAX_CHANNELS, context.destination.maxChannelCount || 2)); }

  private async apply(): Promise<void> {
    const { context, input } = this;
    if (!context || !input) return this.report();
    const s = speakerSettings(this.settings), destination = context.destination;
    if (!s.on) {
      if (this.route !== 'direct') {
        input.disconnect();
        if (this.route === 'speakers') { destination.channelCount = 2; destination.channelInterpretation = 'speakers'; }
        input.connect(destination); this.route = 'direct';
      }
      this.notice = null;
      return this.report();
    }
    if (this.route === 'direct') { input.disconnect(); this.route = 'none'; }
    const missing = speakerFirIds(s).filter((id) => !this.files.has(id));
    if (missing.length) { this.notice = 'FIR-Datei wird geladen …'; return this.report(); }
    try {
      const node = await (this.node ??= this.createNode(context));
      if (this.context !== context || !speakerSettings(this.settings).on) return;
      for (const id of speakerFirIds(s)) {
        if (this.posted.has(id)) continue;
        node.port.postMessage({ type: 'fir', id, channels: resampleFir(this.files.get(id)!, context.sampleRate) });
        this.posted.add(id);
      }
      node.port.postMessage({ type: 'setup', settings: this.settings });
      if (this.route !== 'speakers') { input.connect(node); this.route = 'speakers'; }
      const available = this.outputs(context);
      this.notice = s.out.length > available ? `Das Gerät hat nur ${available} Ausgänge, eingestellt sind ${s.out.length}. Die übrigen Kanäle fehlen.` : null;
    } catch (error) {
      this.node = null;
      this.notice = `Lautsprecher-Ausgang gestört: ${(error as Error)?.message ?? error}. Der Ausgang bleibt still.`;
    }
    this.report();
  }

  private async createNode(context: AudioContext): Promise<AudioWorkletNode> {
    if (!context.audioWorklet) throw new Error('Der Browser braucht dafür eine sichere Verbindung (https)');
    await addVerifiedModule(context.audioWorklet, '/worklets/speakerProcessor.js');
    const channels = this.outputs(context), node = new AudioWorkletNode(context, 'speaker-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [channels], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    });
    const fail = (text: string) => { this.notice = `Lautsprecher-Ausgang gestört: ${text}`; this.report(); };
    node.port.onmessage = (event: MessageEvent) => { if (event.data?.type === 'error') fail(String(event.data.message)); };
    node.onprocessorerror = () => fail('Tonbearbeitung abgestürzt. Seite neu laden.');
    context.destination.channelCount = channels;
    context.destination.channelInterpretation = 'discrete';
    node.connect(context.destination);
    return node;
  }

  private report(): void {
    const s = speakerSettings(this.settings), context = this.context;
    this.onStatus({
      on: s.on, configured: s.out.length, outputs: context ? this.outputs(context) : 0, notice: s.on ? this.notice : null,
      latencyMs: s.on && s.linear && context ? Math.round((linearPhaseTaps(context.sampleRate) / 2 / context.sampleRate) * 1000) : 0,
    });
  }
}
