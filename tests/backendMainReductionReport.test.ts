// Anzeige der Pegelreduktion des Backend-Main: beide Stufen (Kompressor, Limiter), an alle Mitglieder.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { attachBackendMainTransport } from '../server/backendMainTransport';
import { encodeBackendMainInput } from '../src/core/transport/backendMainProtocol';
import { applyWaveformMessage } from '../src/hooks/useBackendWaveform';

vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: {} }));

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });

describe('Pegelreduktion des Backend-Main', () => {
  it('meldet die Kompressorstufe getrennt vom Limiter; zusammen ergeben sie die Absenkung', () => {
    const SR = 48000, N = 480, amp = 1.6;
    const p = new BackendMainProcessors(SR);
    const block = new Float32Array(N * 2);
    let out = block;
    for (let b = 0; b < 200; b++) {
      for (let i = 0; i < N; i++) block[2 * i] = block[2 * i + 1] = amp * Math.sin(2 * Math.PI * 997 * (b * N + i) / SR);
      out = p.process(new Map([['drop', block]]), {});
    }
    const { compressorDb, gainReductionDb } = p.lastReport.limiter!;
    expect(compressorDb).toBeGreaterThan(1);
    expect(gainReductionDb).toBeGreaterThan(0.1);
    let peak = 0; for (const v of out) peak = Math.max(peak, Math.abs(v));
    expect(20 * Math.log10(amp / peak)).toBeCloseTo(compressorDb + gainReductionDb, 0);
  });

  it('erreicht alle Mitglieder über onTelemetry, auch ohne verbundenes Main-Gerät, höchstens alle 100 ms', async () => {
    const server = createServer(); const seen: Array<{ session: string; value: Record<string, unknown>; at: number }> = [];
    const transport = attachBackendMainTransport(server, { authenticate: () => 'u', authorize: () => true, sampleRate: () => 48000,
      onTelemetry: (session, value) => { seen.push({ session, value, at: performance.now() }); } });
    closers.push(() => { transport.close(); server.close(); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/main-audio?role=contributor&session=studio&plugin=drop`);
    ws.on('error', () => {}); closers.push(() => ws.terminate());
    const [ready] = await once(ws, 'message');
    const start = JSON.parse(ready.toString()).frame + 9600;
    const pcm = Buffer.alloc(4800 * 6);
    for (let i = 0; i < 9600; i++) pcm.writeIntLE(i % 40 < 20 ? 8388607 : -8388608, i * 3, 3);
    for (let n = 0; n < 5; n++) ws.send(encodeBackendMainInput(n, start + n * 4800, pcm));
    const deadline = Date.now() + 5000;
    const loud = () => seen.find(s => (s.value.peakL as number) > 0.5);
    while (!loud() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    expect(loud()?.session).toBe('studio');
    for (const s of seen) expect((s.value.frames as number)).toBeGreaterThanOrEqual(4800);
    const parsed = applyWaveformMessage(null, loud()!.value)!;
    expect(parsed.compressorDb! + parsed.limiterDb!).toBeGreaterThan(0.5);
    expect(parsed.makeupDb).toBe(0);
  });

  it('ältere Meldungen ohne Master-Werte bleiben gültig (unbekannt statt 0)', () => {
    const v = applyWaveformMessage(null, { type: 'waveform-peak', frame: 0, frames: 1, sampleRate: 48000, peakL: 0, peakR: 0, rmsL: 0, rmsR: 0, clipped: 0 })!;
    expect(v.compressorDb).toBeNull(); expect(v.limiterDb).toBeNull(); expect(v.makeupDb).toBe(0);
  });
});
