import { expect, it } from 'vitest';
import { openBackendMainPublisher } from '../src/core/audio/backendMainPublisher';
import { BackendMainResampler } from '../src/core/audio/backendMainResampler';
import { encodeBackendMainInput } from '../src/core/transport/backendMainProtocol';

// TODO 3.4: Referenz = bisheriges Verhalten (JS-Zahlenarrays, push/slice), hier unabhängig nachgebaut.
function legacyPackets(blocks: Float32Array[][], sourceRate: number, rate: number, startFrame: number): Uint8Array[] {
  const out: Uint8Array[] = []; let pending: number[][] = [[], []]; let sequence = 0, frame = startFrame + rate;
  const resampler = sourceRate !== rate ? new BackendMainResampler(sourceRate, rate) : null;
  for (const b of blocks) {
    const channels = resampler ? resampler.process(b, b[0].length) : b;
    for (let i = 0; i < channels[0].length; i++) for (let c = 0; c < 2; c++) pending[c].push(Math.max(-4, Math.min(4, channels[c][i])));
    const packetFrames = rate / 100;
    while (pending[0].length >= packetFrames) {
      const pcm = new Uint8Array(packetFrames * 6); let headroom = false;
      for (let i = 0; i < packetFrames; i++) for (let c = 0; c < 2; c++) if (pending[c][i] > 1 || pending[c][i] < -1) headroom = true;
      const scale = headroom ? 8388608 / 4 : 8388608;
      for (let i = 0; i < packetFrames; i++) for (let c = 0; c < 2; c++) {
        const v = Math.max(-8388608, Math.min(8388607, Math.round(pending[c][i] * scale))); const o = i * 6 + c * 3;
        pcm[o] = v & 255; pcm[o + 1] = (v >> 8) & 255; pcm[o + 2] = (v >> 16) & 255;
      }
      out.push(encodeBackendMainInput(sequence++, frame, pcm, headroom)); frame += packetFrames;
      pending = [pending[0].slice(packetFrames), pending[1].slice(packetFrames)];
    }
  }
  return out;
}
async function run(blocks: Float32Array[][], sourceRate: number, rate: number) {
  // Ohne vi.fn: dessen Aufrufprotokoll nutzt selbst Array.push und würde den Allokationstest verfälschen.
  const packets: Uint8Array[] = [];
  const socket = { readyState: 1, onmessage: null as ((e: { data: string }) => void) | null, onerror: null, onclose: null, send: (p: Uint8Array) => { packets[packets.length] = p; }, close: () => undefined, bufferedAmount: 0 };
  const opening = openBackendMainPublisher({ requestTicket: async () => ({ ticket: 't', session: 's', role: 'contributor', plugin: 'drop' }), createSocket: () => socket as unknown as WebSocket, origin: 'https://example.test', onError: e => { throw e; } }, 'drop');
  await Promise.resolve(); socket.onmessage?.({ data: JSON.stringify({ type: 'ready', sampleRate: rate, frame: 1000, format: 's24le', channels: 2 }) });
  const publisher = await opening;
  return { publisher, socket, sent: () => packets };
}
function makeBlocks(sizes: number[]): Float32Array[][] {
  let seed = 12345, t = 0; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  return sizes.map(n => [0, 1].map(c => Float32Array.from({ length: n }, () => Math.sin(++t * 0.01 + c) * (rnd() < 0.02 ? 6 * rnd() : 0.9) + (rnd() - 0.5) * 0.1)));
}
const odd = [1, 7, 127, 128, 333, 959, 961, 3, 4799, 9600, 17, 1234, 5000, 2, 960, 4411];

it('liefert bitgleiche Pakete wie das alte Array-Verhalten (ungerade Blockgrößen, Headroom, große Blöcke)', async () => {
  for (const rate of [48000, 96000, 192000]) {
    const blocks = makeBlocks(odd.filter(n => n <= rate / 10));
    const { sent, publisher } = await run(blocks, rate, rate);
    for (const b of blocks) publisher.send({ channels: b, frameCount: b[0].length, sampleRate: rate, timestamp: 0 });
    const expected = legacyPackets(blocks, rate, rate, 1000);
    expect(expected.length).toBeGreaterThan(5); expect(sent()).toEqual(expected);
  }
});
it('bleibt mit SRC (44,1 kHz → 96 kHz) bitgleich, auch bei maximalen 100-ms-Blöcken', async () => {
  const blocks = makeBlocks([4410, 1, 441, 4410, 4410, 99, 4409, 4410]);
  const { sent, publisher } = await run(blocks, 44100, 96000);
  for (const b of blocks) publisher.send({ channels: b, frameCount: b[0].length, sampleRate: 44100, timestamp: 0 });
  expect(sent()).toEqual(legacyPackets(blocks, 44100, 96000, 1000));
});
it('erzeugt im Sammelpfad keine JS-Arrays je Block (kein push/slice)', async () => {
  const blocks = makeBlocks(Array(200).fill(128));
  const { publisher, sent } = await run(blocks.slice(0, 1), 96000, 96000);
  publisher.send({ channels: blocks[0], frameCount: 128, sampleRate: 96000, timestamp: 0 });
  const proto = Array.prototype as unknown as Record<'push' | 'slice', (...a: unknown[]) => unknown>;
  const original = { push: proto.push, slice: proto.slice }; const calls = { push: 0, slice: 0 };
  proto.push = function (this: unknown[], ...a: unknown[]) { calls.push++; return original.push.apply(this, a); };
  proto.slice = function (this: unknown[], ...a: unknown[]) { calls.slice++; return original.slice.apply(this, a); };
  try { for (const b of blocks) publisher.send({ channels: b, frameCount: 128, sampleRate: 96000, timestamp: 0 }); }
  finally { proto.push = original.push; proto.slice = original.slice; }
  expect(calls).toEqual({ push: 0, slice: 0 });
  expect(sent().length).toBe(Math.floor(201 * 128 / 960));
});
