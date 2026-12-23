// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { BackendMainProcessors, type ProcessorSnapshot } from '../server/backendMainProcessors';
import { V2_CHANNELS } from '../src/core/audio/V2StudioGraph';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';

/**
 * TODO 3.2: Monitor gegen Backend-Main über > 60 s statt 0,32 s – mit Halter-/Epochenwechseln,
 * An/Aus von masterMONK, Pausen und sehr leisen Ausklängen (Denormals). Streaming ohne
 * Vorratspuffer, damit der Test klein bleibt. Key Lock liegt in der Quelle (V2SinkEngine) vor dem
 * gemeinsamen Abgriff und gehört nicht in diesen Kettenvergleich.
 */
const N = 128;
function run(sampleRate: 48000 | 96000, seconds: number) {
  const monitor = new V2MonitorGraph(sampleRate, N);
  const backend = new BackendMainProcessors(sampleRate);
  const silence = new Float32Array(N);
  const blocks = Math.ceil(seconds * sampleRate / N), perSecond = sampleRate / N;
  let worst = 0, worstAt = 0, peak = 0, bad = 0;
  for (let b = 0; b < blocks; b++) {
    const second = Math.floor(b / perSecond);
    const left = new Float32Array(N), right = new Float32Array(N), inter = new Float32Array(2 * N);
    // Je 10 s: 6 s Ton, 3 s Ausklang bis unter 1e-40, 1 s digitale Stille.
    const phase = (b / perSecond) % 10;
    const amp = phase < 6 ? 0.6 : phase < 9 ? 0.6 * Math.pow(10, -(phase - 6) * 14) : 0;
    for (let i = 0; i < N; i++) {
      const t = (b * N + i) / sampleRate;
      left[i] = amp * Math.sin(2 * Math.PI * 440 * t); right[i] = amp * Math.sin(2 * Math.PI * 97 * t + 0.3);
      inter[2 * i] = left[i]; inter[2 * i + 1] = right[i];
    }
    const active = second % 8 !== 7; // alle 8 s eine Sekunde aus
    const parameters = { gain: [0.5, 1.2, 1.8, 0.9][Math.floor(second / 4) % 4] };
    const snapshot: ProcessorSnapshot = { master: { active, parameters, epoch: 1 + Math.floor(second / 5) } };
    monitor.setMasterLimiter(active, parameters);
    monitor.setSourceBuffer('channel1', [left, right]);
    for (const channel of V2_CHANNELS) if (channel !== 'channel1') monitor.setSourceBuffer(channel, [silence]);
    const mon = monitor.renderMain({ sampleRate, bufferSize: N, quantum: N / sampleRate, currentTime: b * N / sampleRate })!;
    const be = backend.process(new Map([['drop', inter]]), snapshot, N);
    for (let i = 0; i < N; i++) for (let ch = 0; ch < 2; ch++) {
      const m = mon[ch][i], s = be[2 * i + ch], diff = Math.abs(m - s);
      if (!Number.isFinite(m) || !Number.isFinite(s)) bad++;
      if (diff > worst) { worst = diff; worstAt = b * N / sampleRate; }
      if (Math.abs(s) > peak) peak = Math.abs(s);
    }
  }
  return { worst, worstAt, peak, bad };
}

describe('Monitor = Backend-Main im Dauerlauf', () => {
  it.each([[48000, 62], [96000, 12]] as const)('%i Hz über %i s: keine Drift, keine NaN', (sampleRate, seconds) => {
    const result = run(sampleRate, seconds);
    expect(result.peak).toBeGreaterThan(0.3);
    expect(result.bad).toBe(0);
    expect(result.worst, `größte Abweichung bei ${result.worstAt.toFixed(2)} s`).toBe(0);
  }, 180_000);
});
