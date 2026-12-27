/**
 * TODO 3.1 „Harte Begrenzung vor dem Master“: Beitragskanäle tragen Übersteuerung
 * bis +12,04 dBFS per `BMA2`-Paket (PCM24 um 2 Bit verkleinert, serverseitig
 * zurückgeschoben). Pakete im Bereich ±1,0 bleiben `BMA1` und bitgleich.
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachBackendMainTransport } from '../server/backendMainTransport';
import { BackendMainMixer } from '../server/backendMainMixer';
import { backendMainInputShift, decodeBackendMainInput, encodeBackendMainInput } from '../src/core/transport/backendMainProtocol';
import { openBackendMainPublisher } from '../src/core/audio/backendMainPublisher';
import { createBackendMainLazyPublisher } from '../src/core/audio/backendMainLazyPublisher';
import { backendMainClipStats, resetBackendMainClipStats, trackBackendMainClipSource } from '../src/core/audio/backendMainClipStats';
import type { PluginAudioBlock } from '../src/plugins/plugin_interface';

import { limiterOffProvider } from './fixtures/limiterOff';

// Betreiber 2026-12-15: Limiter standardmäßig an – diese Tests prüfen die Stufen davor (Limiter ausdrücklich aus).
const LIMITER_OFF = limiterOffProvider();

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });
beforeEach(() => resetBackendMainClipStats());

const block = (values: number[], rate = 48000): PluginAudioBlock => ({ channels: [Float32Array.from(values), Float32Array.from(values)], frameCount: values.length, sampleRate: rate, timestamp: 0 });

/** Publisher-Pakete eines Blocks (Server 48 kHz, eine 10-ms-Einheit = 480 Frames). */
async function packetsFor(values: number[]): Promise<Uint8Array[]> {
  const socket = { readyState: 1, onmessage: null as ((e: { data: string }) => void) | null, onerror: null, onclose: null, send: vi.fn(), close: vi.fn(), bufferedAmount: 0 };
  const opening = openBackendMainPublisher({ requestTicket: async () => ({ ticket: 't', session: 's', role: 'contributor', plugin: 'drop' }), createSocket: () => socket as unknown as WebSocket & globalThis.WebSocket, origin: 'https://example.test' } as never, 'drop');
  await Promise.resolve();
  socket.onmessage?.({ data: JSON.stringify({ type: 'ready', sampleRate: 48000, frame: 0, format: 's24le', channels: 2 }) });
  const publisher = await opening;
  publisher.send(block(values));
  publisher.close();
  return socket.send.mock.calls.map((c) => c[0] as Uint8Array);
}

function mixPackets(packets: Uint8Array[]): Float64Array {
  const mixer = new BackendMainMixer(48000, LIMITER_OFF);
  let frames = 0;
  for (const p of packets) {
    const decoded = decodeBackendMainInput(p)!;
    mixer.enqueue('drop', decoded.sequence, decoded.startFrame, decoded.pcm, decoded.shift);
    frames += decoded.pcm.byteLength / 6;
  }
  const start = decodeBackendMainInput(packets[0])!.startFrame;
  while (mixer.frame < start) mixer.mix(Math.min(4800, start - mixer.frame)); // bis zum ersten Paket (Stille)
  const out = mixer.mix(frames);
  return Float64Array.from({ length: frames }, (_, i) => out.pcm.readIntLE(i * 6, 3) / 8388608);
}

it('64-bit frame timeline accepts samples beyond the legacy 32-bit limit', () => {
  const mixer = new BackendMainMixer(48000, LIMITER_OFF);
  mixer.frame = 0x1_0000_0000;
  mixer.enqueue('song', 0, mixer.frame, new Uint8Array(6));
  expect(mixer.mix(1).startFrame).toBe(0x1_0000_0000);
});

it('Protokoll: legacy and 64-bit frame headers round-trip, including headroom variants', () => {
  const pcm = new Uint8Array(12);
  for (const [frame, headroom, expectedMagic] of [
    [0, false, 'BMA1'], [0, true, 'BMA2'], [0x1_0000_0000, false, 'BMA3'], [0x1_0000_0001, true, 'BMA4'],
  ] as const) {
    const packet = encodeBackendMainInput(9, frame, pcm, headroom);
    expect(String.fromCharCode(...packet.slice(0, 4))).toBe(expectedMagic);
    expect(decodeBackendMainInput(packet)).toEqual({ sequence: 9, startFrame: frame, pcm: packet.subarray(expectedMagic === 'BMA1' || expectedMagic === 'BMA2' ? 16 : 20), shift: headroom ? 2 : 0 });
  }
  expect(backendMainInputShift('BMA1')).toBe(0);
  expect(backendMainInputShift('BMA2')).toBe(2);
  expect(backendMainInputShift('BMA3')).toBe(0);
  expect(backendMainInputShift('BMA4')).toBe(2);
  expect(backendMainInputShift('BMA5')).toBeUndefined();
  expect(decodeBackendMainInput(new Uint8Array(20))).toBeUndefined();
  expect(() => encodeBackendMainInput(0, Number.MAX_SAFE_INTEGER + 1, pcm)).toThrow();
  expect(() => new BackendMainMixer(48000, LIMITER_OFF).enqueue('x', 0, 0, new Uint8Array(6), 1)).toThrow();
});

it('+6 dBFS-Sinus erreicht den Mixer unbegrenzt (vorher hart auf ±1,0), Vergleich gegen die Quelle', async () => {
  const src = Array.from({ length: 480 }, (_, i) => 2 * Math.sin((2 * Math.PI * 1000 * i) / 48000));
  const packets = await packetsFor(src);
  expect(String.fromCharCode(...packets[0].slice(0, 4))).toBe('BMA2');
  const mixer = new BackendMainMixer(48000, LIMITER_OFF);
  const view = new DataView(packets[0].buffer, packets[0].byteOffset);
  mixer.enqueue('drop', 0, view.getUint32(8, true), packets[0].subarray(16), 2);
  // Interne Summe vor der PCM24-Ausgabe: Spitze ≈ 2,0 statt 1,0; Abweichung = PCM22-Quantisierung.
  const seen: number[] = [];
  const orig = mixer.processors.process.bind(mixer.processors);
  mixer.processors.process = (sources, snap, frames) => { for (const s of sources.values()) for (let i = 0; i < s.length; i += 2) seen.push(s[i]); return orig(sources, snap, frames); };
  while (mixer.frame < view.getUint32(8, true)) mixer.mix(Math.min(4800, view.getUint32(8, true) - mixer.frame));
  mixer.mix(480);
  const fromPacket = seen.slice(-480);
  let peak = 0, err = 0;
  for (let i = 0; i < 480; i++) { peak = Math.max(peak, Math.abs(fromPacket[i])); err = Math.max(err, Math.abs(fromPacket[i] - Math.fround(src[i]))); }
  expect(peak).toBeGreaterThan(1.99);
  expect(err).toBeLessThanOrEqual(2 / 8388608); // halbe Stufe von 2^-21 plus Float32-Rundung
});

it('Signale im Bereich bleiben bitgleich (BMA1, unverändert gegenüber bisher)', async () => {
  const src = Array.from({ length: 480 }, (_, i) => 0.9 * Math.sin((2 * Math.PI * 997 * i) / 48000));
  const packets = await packetsFor(src);
  expect(String.fromCharCode(...packets[0].slice(0, 4))).toBe('BMA1');
  const out = mixPackets(packets);
  for (let i = 0; i < 480; i++) expect(out[i]).toBe(Math.max(-8388608, Math.min(8388607, Math.round(Math.fround(src[i]) * 8388608))) / 8388608);
});

it('Transport nimmt BMA2 an und weist unbekannte Protokollversionen ab', async () => {
  const server = createServer();
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(),
    authenticate: () => 'user', authorize: () => true,
    encodeFlac: async () => { await new Promise(resolve => setTimeout(resolve, 150)); return Buffer.from('fLaC'); },
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const base = `ws://127.0.0.1:${port}/api/main-audio?session=studio`;
  const receiver = new WebSocket(`${base}&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  const output: Array<{ meta: { startFrame: number; format: string }; data: Buffer }> = []; let pending: { startFrame: number; format: string } | undefined;
  receiver.on('message', (data, binary) => { if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') pending = m; } else if (pending) { output.push({ meta: pending, data: Buffer.from(data as Buffer) }); pending = undefined; } });
  await once(receiver, 'open');
  const contributor = new WebSocket(`${base}&role=contributor&plugin=synth`); contributor.on('error', () => {}); closers.push(() => contributor.terminate());
  const [ready] = await once(contributor, 'message');
  // 1 s Vorlauf (innerhalb maxAheadFrames = 2 s): unter Volllast der Suite kam das Paket bei 0,3 s
  // gelegentlich erst nach dem Rendern dieses Blocks an und der Block war still.
  const start = JSON.parse(ready.toString()).frame + 96000;
  const pcm = Buffer.alloc(9600 * 6); for (let i = 0; i < pcm.length; i += 3) pcm.writeIntLE(1048576, i, 3); // ×4 → 0,5
  contributor.send(encodeBackendMainInput(0, start, pcm, true));
  const deadline = Date.now() + 4000;
  while (!output.some(chunk => chunk.meta.startFrame === start) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const raw = output.find(chunk => chunk.meta.startFrame === start)!;
  expect(raw.meta.format).toBe('s24le');
  expect(raw.data.readIntLE(0, 3)).toBe(4194304);
  const bad = encodeBackendMainInput(1, start + 9600, new Uint8Array(6)); bad[3] = 0x35;
  contributor.send(bad);
  const [code] = await once(contributor, 'close'); expect(code).toBe(1008);
});

it('schon der erste Block nutzt die Session-Einstellungen: ausgeschalteter Limiter verzögert Main nie', async () => {
  const server = createServer();
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(), encoding: 'pcm24',
    authenticate: () => 'user', authorize: () => true,
    // Spätere Schnappschüsse kommen nie an: es zählt nur, was der Mixer beim Start bekommt.
    onWorkerCreated: client => { client.snapshot = () => {}; },
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/main-audio?session=studio`;
  const receiver = new WebSocket(`${base}&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  const blocks: Buffer[] = [];
  receiver.on('message', (data, binary) => { if (binary) blocks.push(Buffer.from(data as Buffer)); });
  await once(receiver, 'open');
  const contributor = new WebSocket(`${base}&role=contributor&plugin=synth`); contributor.on('error', () => {}); closers.push(() => contributor.terminate());
  const [ready] = await once(contributor, 'message');
  const pcm = Buffer.alloc(9600 * 6); for (let i = 0; i < pcm.length; i += 3) pcm.writeIntLE(1048576, i, 3);
  contributor.send(encodeBackendMainInput(0, JSON.parse(ready.toString()).frame + 96000, pcm, true));
  await vi.waitFor(() => expect(blocks.some(b => b.some(Boolean))).toBe(true), { timeout: 4000, interval: 20 });
  // Beginn liegt auf der Blockgrenze: ohne Limiter-Vorschau ist schon das erste Sample laut.
  expect(blocks.find(b => b.some(Boolean))!.readIntLE(0, 3)).toBe(4194304);
});

it('perforMONK-Zähler: je Quelle kumuliert über Wiederöffnungen', async () => {
  let clips = 3, overs = 7;
  const inner = { send: vi.fn(), close: vi.fn(), getClipCount: () => clips, getOverCount: () => overs };
  const lazy = createBackendMainLazyPublisher(async () => inner, vi.fn());
  const release = trackBackendMainClipSource('song', lazy);
  lazy.send(block(Array(480).fill(0.5))); await Promise.resolve(); await Promise.resolve();
  expect(backendMainClipStats()).toEqual([{ id: 'song', clips: 3, overs: 7 }]);
  // 2 s Stille: Strom endet, Zähler bleiben erhalten; neuer Strom zählt dazu.
  for (let i = 0; i < 200; i++) lazy.send(block(Array(480).fill(0)));
  clips = 1; overs = 2;
  lazy.send(block(Array(480).fill(0.5))); await Promise.resolve(); await Promise.resolve();
  expect(backendMainClipStats()).toEqual([{ id: 'song', clips: 4, overs: 9 }]);
  lazy.close(); release();
  expect(backendMainClipStats()).toEqual([{ id: 'song', clips: 4, overs: 9 }]);
});
