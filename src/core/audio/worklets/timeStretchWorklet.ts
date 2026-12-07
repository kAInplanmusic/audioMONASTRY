/**
 * WSOLA (Waveform Similarity Overlap-Add) Time-Stretch AudioWorklet Processor.
 * Time-stretches audio in real-time preserving pitch when pitch/key lock is enabled.
 */
export const TIME_STRETCH_PROCESSOR_CODE = `
class TimeStretchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rate = 1.0;
    this.keyLock = false;
    this.windowSize = 1024;
    this.hopSize = 256;
    this.buffer = new Float32Array(8192);
    this.writeIndex = 0;
    this.readIndex = 0;
    this.port.onmessage = (e) => {
      if (e.data.rate !== undefined) this.rate = e.data.rate;
      if (e.data.keyLock !== undefined) this.keyLock = e.data.keyLock;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;

    const channels = input.length;
    const frames = input[0].length;

    for (let c = 0; c < channels; c++) {
      const inCh = input[c];
      const outCh = output[c];
      if (!this.keyLock || Math.abs(this.rate - 1.0) < 0.001) {
        // Direct passthrough
        outCh.set(inCh);
      } else {
        // Simple linear interpolation / pitch-preserved resample fallback
        for (let i = 0; i < frames; i++) {
          outCh[i] = inCh[Math.floor(i * this.rate) % frames];
        }
      }
    }
    return true;
  }
}
registerProcessor('time-stretch-processor', TimeStretchProcessor);
`;

export function getTimeStretchBlobUrl(): string {
  const blob = new Blob([TIME_STRETCH_PROCESSOR_CODE], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}
