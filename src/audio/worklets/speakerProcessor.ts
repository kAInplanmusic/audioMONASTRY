import { SpeakerEngine } from '../../core/dsp/speakerEngine';
import { speakerSettings } from '../../core/dsp/speakerSettings';

/**
 * speakerProcessor – Lautsprecher-Ausgang von dspMONK am PA-Gerät (`/master-out`)
 * ------------------------------------------------------------------------------
 * Stereo hinein, bis zu 8 Endstufenkanäle hinaus. Bis zum ersten `setup` bleibt er still:
 * ungefilterter Ton könnte Hochtöner beschädigen.
 *   { type: 'fir', id, channels: Float32Array[] }   Koeffizienten in Geräterate
 *   { type: 'setup', settings }                     Session-Abschnitt `dsp.output`
 */
const SILENCE = new Float32Array(128);

class SpeakerProcessor extends AudioWorkletProcessor {
  private readonly engine = new SpeakerEngine(sampleRate);
  private readonly firs = new Map<string, Float32Array[]>();

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data ?? {};
      try {
        if (data.type === 'fir') this.firs.set(String(data.id), data.channels);
        else if (data.type === 'setup') this.engine.configure(speakerSettings(data.settings), this.firs);
      } catch (error) { this.port.postMessage({ type: 'error', message: String((error as Error)?.message ?? error) }); }
    };
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0], left = inputs[0]?.[0] ?? SILENCE, right = inputs[0]?.[1] ?? left;
    if (out?.length) this.engine.process(left, right, out, out[0].length);
    return true;
  }
}

registerProcessor('speaker-processor', SpeakerProcessor);
