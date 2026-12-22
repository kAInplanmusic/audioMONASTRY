import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { attachBackendMainTransport, type BackendMainAccess } from '../server/backendMainTransport';
import { encodeBackendMainInput } from '../src/core/transport/backendMainProtocol';
import type { MainProcessorSnapshot } from '../server/backendMainProcessors';

/**
 * Beitritt und normales Ende einer Quelle dürfen den laufenden Main nicht unterbrechen
 * (Regression ca00922b: DSP-Reset und zurückgehaltene Blöcke bei jedem Beitritt/Ende).
 * Nur ein echter Rechteentzug hält Blöcke zurück.
 */
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function studio(authorize: (access: BackendMainAccess<string>) => boolean = () => true) {
  const server = createServer(); const resets: string[] = [];
  const transport = attachBackendMainTransport<string>(server, {
    processorSnapshot: () => ({ master: { active: false, epoch: 'test', settings: { limiter: { active: false } } } }) as unknown as MainProcessorSnapshot,
    authenticate: req => String(req.headers.cookie ?? 'anna'), authorize, encoding: 'pcm24',
    onWorkerCreated: worker => { const reset = worker.revokeSource.bind(worker); worker.revokeSource = plugin => { resets.push(plugin); return reset(plugin); }; },
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/main-audio?session=studio`;
  const open = (query: string, cookie = 'anna') => {
    const ws = new WebSocket(`${base}&${query}`, { headers: { cookie } });
    ws.on('error', () => {}); closers.push(() => ws.terminate()); return ws;
  };
  const chunks: Array<{ start: number; frames: number }> = [];
  const pa = open('role=pa');
  pa.on('message', (data, binary) => {
    if (binary) return;
    const meta = JSON.parse(data.toString());
    if (meta.type === 'chunk') chunks.push({ start: meta.startFrame, frames: meta.frames });
  });
  await once(pa, 'open');
  while (!chunks.length) await wait(5);
  const join = async (plugin: string, cookie?: string) => {
    const ws = open(`role=contributor&plugin=${plugin}`, cookie);
    const [ready] = await once(ws, 'message');
    return { ws, frame: JSON.parse(ready.toString()).frame as number };
  };
  /** Fehlende Frames zwischen den veröffentlichten Blöcken. */
  const missing = () => chunks.slice(1).reduce((sum, chunk, i) => sum + chunk.start - (chunks[i].start + chunks[i].frames), 0);
  return { join, missing, resets };
}
const tone = () => { const pcm = Buffer.alloc(9600 * 6); for (let i = 0; i < pcm.length; i += 3) pcm.writeIntLE(1000000, i, 3); return pcm; };

it('keine Lücke im Main, wenn weitere Quellen beitreten', async () => {
  const main = await studio();
  const first = await main.join('synth');
  for (let i = 0; i < 5; i++) first.ws.send(encodeBackendMainInput(i, first.frame + 48000 + i * 9600, tone()));
  for (const plugin of ['song', 'drop', 'voice']) { await main.join(plugin); await wait(40); }
  await wait(100);
  expect(main.missing()).toBe(0); expect(main.resets).toEqual([]);
});

it('keine Lücke im Main, wenn eine Quelle ausklingt, endet und derselbe Nutzer neu einsetzt', async () => {
  const main = await studio();
  const first = await main.join('synth');
  first.ws.send(encodeBackendMainInput(0, first.frame + 28800, tone()));
  await wait(600);
  first.ws.close(); await wait(300);
  await main.join('synth'); await wait(100);
  expect(main.missing()).toBe(0); expect(main.resets).toEqual([]);
});

it('Rest einer beendeten Quelle spielt aus, solange das Recht besteht', async () => {
  const main = await studio();
  const first = await main.join('synth');
  for (let i = 0; i < 3; i++) first.ws.send(encodeBackendMainInput(i, first.frame + 48000 + i * 9600, tone()));
  await wait(50); first.ws.close(); await wait(1000);
  expect(main.missing()).toBe(0); expect(main.resets).toEqual([]);
});

it('ein zu spätes Paket trennt nur seine Quelle, nicht den Main', async () => {
  const main = await studio();
  const first = await main.join('synth');
  first.ws.send(encodeBackendMainInput(0, 0, tone()));
  const [code] = await once(first.ws, 'close'); await wait(150);
  expect(code).toBe(1008);
  expect(main.missing()).toBe(0); expect(main.resets).toEqual([]);
});

it('Übernahme nach Rechteentzug setzt die DSP weiter zurück, der nächste Einsatz nicht mehr', async () => {
  let owner = 'anna';
  const main = await studio(access => access.role !== 'contributor' || access.principal === owner);
  const first = await main.join('synth');
  first.ws.send(encodeBackendMainInput(0, first.frame + 28800, tone()));
  await wait(600);
  first.ws.close(); await wait(200);
  expect(main.missing()).toBe(0); expect(main.resets).toEqual([]);
  owner = 'ben';
  const second = await main.join('synth', 'ben');
  await wait(100);
  const afterTakeover = main.resets.length; // Unter Last meldet auch der laufende Block den Entzug.
  expect(afterTakeover).toBeGreaterThan(0);
  second.ws.close(); await wait(50);
  await main.join('synth', 'ben');
  expect(main.resets.length).toBe(afterTakeover);
});
