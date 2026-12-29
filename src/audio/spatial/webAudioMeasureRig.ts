/**
 * Mess-Aufbau im Browser (TODO 5.5): Sweep und Mikrofon laufen in EINEM AudioContext
 * auf dem gewählten Ausgabegerät. Damit liegen Abspielen und Aufnahme auf derselben
 * Uhr; was der Browser an Taktanpassung des Mikrofons macht, deckt der Bezug am
 * Anfang und Ende jeder Position ab. Aufgenommen wird nur in den Arbeitsspeicher.
 */
import { addVerifiedModule } from '../../core/audio/workletIntegrity';
import { CAPTURE_CHANNELS, CAPTURE_HEADER_LENGTH, captureContextOffset, captureTotalFrames, initCaptureHeader, readCaptureSince } from '../../core/capture/captureRing';
import { PRE_S, TAIL_S, type MeasureRig } from '../../core/spatial/v2/roomMeasurement';
import { spatialOutputWidth, type SpatialOutputConfig } from '../../core/spatial/v2/outputAdapter';
import { requestUserMedia } from '../../utils/mediaDevices';
import type { SinkAudioContext, WebAudioSpatialOutput } from './webAudioSpatialOutput';

const RING_S = 8;

export interface MeasureInput {
  /** Aufnahme ab Kontext-Frame; `null`, solange sie noch nicht vollständig ist. */
  read(fromFrame: number, frames: number): Float32Array | null;
  close(): void;
}
export type MeasureInputFactory = (ctx: SinkAudioContext, deviceId: string) => Promise<MeasureInput>;

/** Mikrofon ohne jede Sprachverbesserung; meldet der Browser sie trotzdem als aktiv, wird nicht gemessen. */
export const openMeasureInput: MeasureInputFactory = async (ctx, deviceId) => {
  if (typeof SharedArrayBuffer === 'undefined') throw new Error('Browser unterstützt die Aufnahme hier nicht');
  const off = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  const stream = await requestUserMedia({ audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), ...off, channelCount: 1 } });
  const stopTracks = () => { for (const t of stream.getTracks()) t.stop(); };
  try {
    const s = stream.getAudioTracks()[0]?.getSettings();
    if (!s || s.echoCancellation || s.noiseSuppression || s.autoGainControl) throw new Error('Mikrofon lässt sich nicht ohne Sprachfilter öffnen');
    await addVerifiedModule(ctx.audioWorklet, '/worklets/captureTapProcessor.js');
    const frames = Math.ceil(RING_S * ctx.sampleRate);
    const data = new SharedArrayBuffer(frames * CAPTURE_CHANNELS * 4), headerBuf = new SharedArrayBuffer(CAPTURE_HEADER_LENGTH * 4);
    const left = new Float32Array(data, 0, frames), right = new Float32Array(data, frames * 4, frames), header = new Int32Array(headerBuf);
    initCaptureHeader(header, frames, ctx.sampleRate);
    const node = new AudioWorkletNode(ctx, 'capture-tap-processor', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
    node.port.postMessage({ type: 'capture-sab', data, header: headerBuf, frames });
    const source = ctx.createMediaStreamSource(stream);
    source.connect(node); node.connect(ctx.destination);
    return {
      read(fromFrame, count) {
        const offset = captureContextOffset(header);
        if (offset === null || captureTotalFrames(header) + offset < fromFrame + count) return null;
        const r = readCaptureSince(left, right, header, fromFrame - offset, 1024);
        if (r.lost || r.left.length < count) throw new Error('Aufnahme lückenhaft');
        return r.left.slice(0, count);
      },
      close() { node.port.postMessage({ type: 'capture-stop' }); source.disconnect(); node.disconnect(); stopTracks(); },
    };
  } catch (error) { stopTracks(); throw error; }
};

export class WebAudioMeasureRig implements MeasureRig {
  private constructor(private readonly output: WebAudioSpatialOutput, private readonly ctx: SinkAudioContext,
    private readonly config: SpatialOutputConfig, private readonly input: MeasureInput) {}
  get sampleRate(): number { return this.config.sampleRate; }

  static async open(output: WebAudioSpatialOutput, config: SpatialOutputConfig, micId: string, openInput: MeasureInputFactory = openMeasureInput): Promise<WebAudioMeasureRig> {
    await output.open(config);
    try {
      const ctx = output.context!;
      return new WebAudioMeasureRig(output, ctx, config, await openInput(ctx, micId));
    } catch (error) { await output.close(); throw error; }
  }

  async measure(channel: number, stimulus: Float32Array, signal: AbortSignal): Promise<{ recording: Float32Array; stimulusAt: number }> {
    if (!Number.isSafeInteger(channel) || channel < 0 || channel >= spatialOutputWidth(this.config)) throw new RangeError('Invalid measurement channel');
    signal.throwIfAborted();
    this.output.assertOnline();
    const { ctx } = this, rate = this.sampleRate, pre = Math.round(PRE_S * rate);
    const start = Math.ceil(ctx.currentTime * rate) + pre + Math.round(0.05 * rate);
    const buffer = ctx.createBuffer(ctx.destination.channelCount, stimulus.length, rate);
    buffer.getChannelData(this.config.channelMap[channel]).set(stimulus);
    const node = ctx.createBufferSource();
    node.channelInterpretation = 'discrete';
    node.buffer = buffer;
    node.connect(ctx.destination);
    node.start(start / rate);
    const abort = () => { try { node.stop(); } catch { /* schon zu Ende */ } };
    signal.addEventListener('abort', abort);
    try {
      const frames = pre + stimulus.length + Math.round(TAIL_S * rate);
      const deadline = Date.now() + frames / rate * 1000 + 3000;
      for (;;) {
        const recording = this.input.read(start - pre, frames);
        if (recording) return { recording, stimulusAt: pre };
        await new Promise((resolve) => setTimeout(resolve, 50));
        signal.throwIfAborted();
        this.output.assertOnline();
        if (Date.now() > deadline) throw new Error('Mikrofon liefert nichts');
      }
    } finally { signal.removeEventListener('abort', abort); node.disconnect(); }
  }
  async close(): Promise<void> {
    try { this.input.close(); } finally { await this.output.close(); }
  }
}
