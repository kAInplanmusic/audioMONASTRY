/**
 * Mehrkanal-Ausgabe auf ein echtes Gerät dieses Rechners (TODO 5.4).
 *
 * Weg: eigener `AudioContext` auf dem gewählten Gerät, Anschlüsse diskret (kein Up-/Downmix).
 * Das deckt USB-Interfaces ab (der Browser nutzt ALSA/PipeWire, CoreAudio, WASAPI) und
 * Netzwerkgeräte, die als Soundkarte erscheinen (z. B. Dante Virtual Soundcard). AES67/AVB ohne
 * Soundkarten-Treiber kann ein Browser nicht; dafür bräuchte es die native Bridge (TODO 5.3).
 *
 * Grenzen, die der Browser setzt: höchstens 32 Kanäle; die echte Taktrate des Geräts ist nicht
 * lesbar (der Browser wandelt bei Abweichung selbst). Getrennt vom Main: der Studio-Ausgang bleibt, wo er ist.
 */
import { checkSpatialBlock, spatialOutputWidth, validateSpatialOutput, type SpatialOutputAdapter, type SpatialOutputCapabilities,
  type SpatialOutputConfig, type SpatialOutputStats } from '../../core/spatial/v2/outputAdapter';
import { createDeviceAudioContext } from '../../core/audio/backends/WebAudioBackend';
import { DEVICE_SAMPLE_RATES } from '../../core/spatial/v2/deviceProfile';

const WEB_AUDIO_MAX_CHANNELS = 32;
/** Vorlauf der ersten Ausgabe; danach schließt Block an Block an. */
const LEAD_S = 0.05;

export type SinkAudioContext = AudioContext & { setSinkId?: (id: string) => Promise<void>; sinkId?: string };
export type SinkContextFactory = (sampleRate: number) => SinkAudioContext;

export class WebAudioSpatialOutput implements SpatialOutputAdapter {
  readonly transport = 'webaudio' as const;
  private ctx: SinkAudioContext | null = null;
  private config: SpatialOutputConfig | null = null;
  private nextTime = 0;
  private blocks = 0;
  private underruns = 0;
  private peaks: number[] = [];

  constructor(private readonly device: { key: string; label: string; deviceId: string },
    private readonly createContext: SinkContextFactory = createDeviceAudioContext, private readonly leadS = LEAD_S) {}

  /** Kontext auf genau diesem Gerät; jeder Zweifel ist ein Fehler, nie das Standardgerät. */
  private async contextOnDevice(sampleRate: number): Promise<SinkAudioContext> {
    const ctx = this.createContext(sampleRate);
    try {
      if (typeof ctx.setSinkId !== 'function') throw new Error('Browser kann das Ausgabegerät nicht wählen');
      await ctx.setSinkId(this.device.deviceId);
      if (ctx.sinkId !== this.device.deviceId) throw new Error('Gerät wurde nicht übernommen');
      if (ctx.sampleRate !== sampleRate) throw new Error('Rate wurde nicht übernommen');
      return ctx;
    } catch (error) {
      await ctx.close().catch(() => undefined);
      throw error;
    }
  }

  private capabilities(maxChannels: number): SpatialOutputCapabilities {
    return {
      id: this.device.key, label: this.device.label, transport: 'webaudio',
      maxDiscreteChannels: Math.min(maxChannels, WEB_AUDIO_MAX_CHANNELS),
      supportedSampleRates: DEVICE_SAMPLE_RATES, sampleFormats: ['f32'],
      supportsExclusive: false, clockDomain: `webaudio:${this.device.key}`, online: true,
    };
  }

  async probe(): Promise<SpatialOutputCapabilities[]> {
    if (this.ctx) return [this.capabilities(this.ctx.destination.maxChannelCount)];
    const ctx = await this.contextOnDevice(48000);
    try { return [this.capabilities(ctx.destination.maxChannelCount)]; } finally { await ctx.close(); }
  }

  async open(config: SpatialOutputConfig): Promise<void> {
    if (this.ctx) throw new Error('Output already open');
    const ctx = await this.contextOnDevice(config.sampleRate);
    try {
      const cap = this.capabilities(ctx.destination.maxChannelCount);
      validateSpatialOutput(config, cap);
      ctx.destination.channelCount = cap.maxDiscreteChannels;
      ctx.destination.channelCountMode = 'explicit';
      ctx.destination.channelInterpretation = 'discrete';
      await ctx.resume();
      if (ctx.state !== 'running') throw new Error('Audioausgabe nicht gestartet');
    } catch (error) {
      await ctx.close().catch(() => undefined);
      throw error;
    }
    this.ctx = ctx;
    this.config = { ...config, channelMap: [...config.channelMap] };
    this.nextTime = 0; this.blocks = 0; this.underruns = 0; this.peaks = [];
  }

  async write(block: readonly Float32Array[]): Promise<void> {
    const { ctx, config } = this;
    if (!ctx || !config) throw new Error('Output not open');
    this.assertOnline();
    this.peaks = checkSpatialBlock(block, config);
    const buffer = ctx.createBuffer(ctx.destination.channelCount, config.blockSize, config.sampleRate);
    for (let c = 0; c < spatialOutputWidth(config); c++) buffer.getChannelData(config.channelMap[c]).set(block[c]);
    const node = ctx.createBufferSource();
    node.channelInterpretation = 'discrete';
    node.buffer = buffer;
    node.connect(ctx.destination);
    if (this.nextTime < ctx.currentTime) {
      if (this.blocks) this.underruns++;
      this.nextTime = ctx.currentTime + this.leadS;
    }
    node.start(this.nextTime);
    this.nextTime += config.blockSize / config.sampleRate;
    this.blocks++;
  }

  /** Offener Kontext auf dem Gerät (Einmessen: Mikrofon auf derselben Uhr). */
  get context(): SinkAudioContext | null { return this.ctx; }
  /** Abgezogenes Gerät: der Browser hält den Kontext an oder springt auf ein anderes. */
  assertOnline(): void {
    if (this.ctx?.state !== 'running' || this.ctx.sinkId !== this.device.deviceId) throw new Error('Device lost');
  }

  stats(): SpatialOutputStats {
    const ctx = this.ctx;
    return { blocks: this.blocks, underruns: this.underruns, peaks: [...this.peaks],
      latencyMs: ctx ? (this.leadS + (ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000 : null,
      queuedMs: ctx ? Math.max(0, this.nextTime - ctx.currentTime) * 1000 : null };
  }

  async close(): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null; this.config = null;
    if (ctx) await ctx.close();
  }
}
