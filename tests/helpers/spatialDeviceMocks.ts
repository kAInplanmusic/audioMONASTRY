import { checkSpatialBlock, spatialOutputWidth, validateSpatialOutput, type SpatialOutputAdapter, type SpatialOutputCapabilities,
  type SpatialOutputConfig, type SpatialOutputStats } from '../../src/core/spatial/v2/outputAdapter';

/** Mock-Profile aus TODO 5.4. Keine Aussage über echte Hardware. */
export const MOCK_DEVICES = {
  usb32: { id: 'mock-usb-32', label: 'Mock USB 32', transport: 'alsa', maxDiscreteChannels: 32, supportedSampleRates: [44100, 48000],
    sampleFormats: ['s24', 's32'], supportsExclusive: true, clockDomain: 'mock-usb', online: true },
  lan32: { id: 'mock-lan-32', label: 'Mock LAN 32', transport: 'network', maxDiscreteChannels: 32, supportedSampleRates: [48000, 96000],
    sampleFormats: ['s24'], supportsExclusive: false, clockDomain: 'mock-ptp', clockLocked: true, online: true },
  discrete34: { id: 'mock-34', label: 'Mock 34 diskret', transport: 'pipewire', maxDiscreteChannels: 34, supportedSampleRates: [48000],
    sampleFormats: ['f32', 's32'], supportsExclusive: true, clockDomain: 'mock-34', online: true },
} as const satisfies Record<string, SpatialOutputCapabilities>;

/** Gerät im Speicher: legt jeden Block auf die physischen Anschlüsse und merkt sich das Ergebnis. */
export class MockDevice implements SpatialOutputAdapter {
  readonly transport;
  ports: Float32Array[] = [];
  opened = 0;
  closed = 0;
  private config: SpatialOutputConfig | null = null;
  private blocks = 0;
  private peaks: number[] = [];
  constructor(public cap: SpatialOutputCapabilities) { this.transport = cap.transport; }
  async probe() { return [this.cap]; }
  async open(config: SpatialOutputConfig) {
    if (this.config) throw new Error('Output already open');
    validateSpatialOutput(config, this.cap);
    this.config = config; this.opened++; this.blocks = 0; this.peaks = [];
  }
  async write(block: readonly Float32Array[]) {
    if (!this.config) throw new Error('Output not open');
    if (!this.cap.online) throw new Error('Device lost');
    this.peaks = checkSpatialBlock(block, this.config);
    this.ports = Array.from({ length: this.cap.maxDiscreteChannels }, () => new Float32Array(this.config!.blockSize));
    for (let c = 0; c < spatialOutputWidth(this.config); c++) this.ports[this.config.channelMap[c]].set(block[c]);
    this.blocks++;
  }
  stats(): SpatialOutputStats { return { blocks: this.blocks, underruns: 0, latencyMs: 0, peaks: [...this.peaks] }; }
  async close() { if (this.config) this.closed++; this.config = null; }
}

/** Nachbau der Web-Audio-Teile, die der Browser-Adapter nutzt. */
export class FakeSinkContext {
  sinkId = '';
  state = 'suspended';
  currentTime = 0;
  baseLatency = 0.01;
  outputLatency = 0.02;
  destination = { maxChannelCount: 2, channelCount: 2, channelCountMode: 'max', channelInterpretation: 'speakers' };
  played: { when: number; channels: Float32Array[] }[] = [];
  constructor(public sampleRate: number, private readonly sinks: Record<string, number>) {}
  async setSinkId(id: string) {
    if (!(id in this.sinks)) throw new Error('NotFoundError');
    this.sinkId = id; this.destination.maxChannelCount = this.sinks[id];
  }
  async resume() { this.state = 'running'; }
  async close() { this.state = 'closed'; }
  createBuffer(n: number, length: number) {
    const channels = Array.from({ length: n }, () => new Float32Array(length));
    return { channels, getChannelData: (c: number) => channels[c] };
  }
  createBufferSource() {
    const node = { buffer: null as null | { channels: Float32Array[] }, channelInterpretation: '', connect: () => undefined,
      start: (when: number) => { this.played.push({ when, channels: node.buffer!.channels }); } };
    return node;
  }
}
