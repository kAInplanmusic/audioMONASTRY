/**
 * Leiser Testton auf genau einem logischen Kanal (TODO 5.4 TEST/BESTÄTIGEN).
 * Grenzen wie `createChannelProbeSchedule`: höchstens −18 dBFS, höchstens 2 s, weich ein- und ausgeblendet.
 */
import { SpatialOutputRouter, spatialOutputWidth, type SpatialOutputAdapter, type SpatialOutputConfig } from './outputAdapter';

export const PROBE_PEAK_DBFS = -30;
export const PROBE_DURATION_MS = 1000;
const FADE_MS = 30;

/** Alle Blöcke des Testtons; jeder andere Kanal ist digital still. */
export function channelProbeBlocks(config: SpatialOutputConfig, channel: number,
  peakDbfs = PROBE_PEAK_DBFS, durationMs = PROBE_DURATION_MS): Float32Array[][] {
  const width = spatialOutputWidth(config);
  if (!Number.isSafeInteger(channel) || channel < 0 || channel >= width) throw new RangeError('Invalid probe channel');
  if (!(peakDbfs >= -80 && peakDbfs <= -18) || !(durationMs >= 100 && durationMs <= 2000)) throw new RangeError('Unsafe probe level/duration');
  const { sampleRate, blockSize } = config;
  const total = Math.round(sampleRate * durationMs / 1000), fade = Math.round(sampleRate * FADE_MS / 1000);
  // Subs hören 1 kHz nicht, Satelliten keine 50 Hz.
  const step = 2 * Math.PI * (channel < config.logicalChannels ? 1000 : 50) / sampleRate;
  const peak = 10 ** (peakDbfs / 20);
  return Array.from({ length: Math.ceil(total / blockSize) }, (_, b) => {
    const block = Array.from({ length: width }, () => new Float32Array(blockSize));
    for (let i = 0; i < blockSize; i++) {
      const n = b * blockSize + i;
      if (n < total) block[channel][i] = Math.sin(step * n) * peak * Math.min(1, n / fade, (total - n) / fade);
    }
    return block;
  });
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done);
});

/** Öffnet das Gerät, spielt den Ton, schließt es in jedem Fall wieder. */
export async function playChannelProbe(adapter: SpatialOutputAdapter, config: SpatialOutputConfig, channel: number, signal: AbortSignal): Promise<void> {
  const blocks = channelProbeBlocks(config, channel);
  const router = new SpatialOutputRouter();
  try {
    await router.activate(adapter, config);
    for (const block of blocks) {
      if (signal.aborted) return;
      await router.send(block);
    }
    await wait(PROBE_DURATION_MS + (router.stats()?.latencyMs ?? 0) + 100, signal);
  } finally {
    await router.stop();
  }
}
