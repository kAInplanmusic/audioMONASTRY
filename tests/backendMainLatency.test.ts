import { afterEach, expect, it, vi } from 'vitest';
import { backendMainLatencyRows, composeBackendMainLatency, encodeLeadByTrack, recordBackendMainLeads, resetBackendMainLatency } from '../src/core/audio/backendMainLatency';
import { openBackendMainPublisher } from '../src/core/audio/backendMainPublisher';
import { BackendMainWorkerClient, type WorkerBlock } from '../server/backendMainWorkerClient';
import { BackendMainMixer } from '../server/backendMainMixer';

afterEach(() => resetBackendMainLatency());

it('TODO 3.5: sums PDC + resampler + measured offset + mixer block; transit/lead are a split of the offset, not added twice', () => {
  const row = composeBackendMainLatency('drop', { sampleRate: 96000, offsetFrames: 96000, resamplerDelayFrames: 64, pluginLatencyFrames: 128 }, 90000, 960, 96000);
  expect(row.totalFrames).toBe(128 + 64 + 96000 + 960);
  expect(row.totalMs).toBeCloseTo((128 + 64 + 96000 + 960) / 96, 6);
  const by = Object.fromEntries(row.parts.map(p => [p.label.trim(), p]));
  expect(by['davon Paketierung+Netz'].frames).toBe(6000);
  expect(by['davon Paketierung+Netz'].kind).toBe('abgeleitet');
  expect(by['davon Vorlauf-Rest'].kind).toBe('gemessen');
  expect(by['Mixer-Block'].kind).toBe('konfiguriert');
  expect(by['Plugin-PDC'].kind).toBe('gemeldet');
});

it('TODO 3.5: shows "not measured" (null) instead of 0 when a part is missing', () => {
  const serverOnly = composeBackendMainLatency('song', undefined, 4000, 960, 96000);
  expect(serverOnly.totalFrames).toBeNull();
  expect(serverOnly.parts.find(p => p.label === 'Versatz bis Main-Frame')!.frames).toBeNull();
  expect(serverOnly.parts.find(p => p.label.trim() === 'davon Vorlauf-Rest')!.frames).toBe(4000);
});

it('TODO 3.5: records server leads from chunk metadata and ignores garbage', () => {
  recordBackendMainLeads({ frames: 960, sampleRate: 96000, leadByTrack: { drop: 91000, bad: 'x' } });
  recordBackendMainLeads(null);
  const rows = backendMainLatencyRows();
  expect(rows.map(r => r.id)).toEqual(['drop']);
  expect(rows[0].parts.find(p => p.label === 'Mixer-Block')!.frames).toBe(960);
  expect(encodeLeadByTrack(new Map([['a', 1.6], ['b', NaN]]))).toEqual({ a: 2 });
});

it('TODO 3.5: mixer places contributions by frame timestamp (arrival time does not shift them)', () => {
  const mixer = new BackendMainMixer(48000);
  const pcm = new Uint8Array(480 * 6); for (let i = 0; i < pcm.length; i += 3) { pcm[i + 2] = 0x20; }
  // Packet for frames 960..1439 arrives before the one for 480..959: both land at their stamps.
  mixer.enqueue('drop', 1, 960, pcm); mixer.enqueue('song', 0, 480, pcm);
  const a = mixer.mix(480); expect(a.missingSamplesByTrack.get('drop')).toBe(960); expect(a.missingSamplesByTrack.get('song')).toBe(960);
  const b = mixer.mix(480); expect(b.missingSamplesByTrack.get('song')).toBe(0); expect(b.missingSamplesByTrack.get('drop')).toBe(960);
  const c = mixer.mix(480); expect(c.missingSamplesByTrack.get('drop')).toBe(0);
});

it('TODO 3.5: publisher measures the offset first sample → Main frame against the estimated server position', async () => {
  let t = 0;
  const socket = { readyState: 1, onmessage: null as ((e: { data: string }) => void) | null, onerror: null, onclose: null, send: vi.fn(), close: vi.fn(), bufferedAmount: 0 };
  const opening = openBackendMainPublisher({ requestTicket: async () => ({ ticket: 't', session: 's', role: 'contributor', plugin: 'drop' }), createSocket: () => socket as unknown as WebSocket, origin: 'https://example.test', now: () => t, pluginLatencyFrames: () => 24 }, 'drop');
  await Promise.resolve(); socket.onmessage?.({ data: JSON.stringify({ type: 'ready', sampleRate: 96000, frame: 1000, format: 's24le', channels: 2 }) });
  const publisher = await opening;
  t = 50; // 50 ms after ready: stamp 97000, server ≈ 1000 + 4800 → offset 91200 frames (950 ms)
  publisher.send({ channels: [new Float32Array(480).fill(0.1), new Float32Array(480).fill(0.1)], frameCount: 480, sampleRate: 48000, timestamp: 0 });
  const row = backendMainLatencyRows().find(r => r.id === 'drop')!;
  const by = Object.fromEntries(row.parts.map(p => [p.label.trim(), p.frames]));
  expect(by['Versatz bis Main-Frame']).toBeCloseTo(91200, 6);
  expect(by['Resampler']).toBe(64); // 32 source frames at 48k → 64 Main frames at 96k
  expect(by['Plugin-PDC']).toBe(48);
  publisher.close();
  expect(backendMainLatencyRows().find(r => r.id === 'drop')).toBeUndefined();
});

it('TODO 3.5: the worker reports the minimum lead per source with the next block', async () => {
  const blocks: WorkerBlock[] = [];
  const worker = new BackendMainWorkerClient(96000, { block: b => { blocks.push(b); worker.ack(b.pcm.byteLength); }, error: () => {} });
  try {
    await worker.ready; const { frame } = await worker.state();
    await worker.enqueue('drop', 0, frame + 96000, new Uint8Array(960 * 6));
    const deadline = Date.now() + 2000;
    while (!blocks.some(b => b.leadByTrack?.drop !== undefined) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    const lead = blocks.find(b => b.leadByTrack?.drop !== undefined)!.leadByTrack!.drop;
    expect(lead).toBeGreaterThan(96000 - 960 * 5);
    expect(lead).toBeLessThanOrEqual(96000);
  } finally { worker.close(); }
});
