import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, expect, it } from 'vitest';
import { attachBackendMainTransport } from '../server/backendMainTransport';
import { encodeBackendMainInput } from '../src/core/transport/backendMainProtocol';
import { limiterOffProvider } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });
it('authenticates upgrades and revokes contributor access before accepting another packet', async () => {
  const server = createServer(); let authorized = true;
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(), authenticate: req => req.headers.cookie === 'session=ok' ? 'user' : null, authorize: access => authorized && access.session === 'studio' && access.plugin === 'synth' });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as {port: number}).port;
  const url = `ws://127.0.0.1:${port}/api/main-audio?role=contributor&session=studio&plugin=synth`;
  const denied = new WebSocket(url); denied.on('error', () => {}); await new Promise<void>(resolve => denied.on('close', () => resolve()));
  const ws = new WebSocket(url, { headers: { cookie: 'session=ok' } }); ws.on('error', () => {}); closers.push(() => ws.terminate());
  const [ready] = await once(ws, 'message'); const frame = JSON.parse(ready.toString()).frame;
  authorized = false;
  ws.send(encodeBackendMainInput(0, frame + 1000, new Uint8Array(6)));
  const [code] = await once(ws, 'close'); expect(code).toBe(1008);
});

it('falls back after a slow FLAC encode with continuous, byte-exact PCM24 chunks', async () => {
  const server = createServer(); let encodes = 0;
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(),
    authenticate: () => 'user', authorize: () => true,
    encodeFlac: async () => { encodes++; await new Promise(resolve => setTimeout(resolve, 150)); return Buffer.from('fLaC'); },
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as {port: number}).port;
  const base = `ws://127.0.0.1:${port}/api/main-audio?session=studio`;
  const receiver = new WebSocket(`${base}&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  const output: Array<{meta: any; data: Buffer}> = []; let pending: any;
  receiver.on('message', (data, binary) => { if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') pending = m; } else if (pending) { output.push({ meta: pending, data: Buffer.from(data as Buffer) }); pending = undefined; } });
  await once(receiver, 'open');
  const contributor = new WebSocket(`${base}&role=contributor&plugin=synth`); contributor.on('error', () => {}); closers.push(() => contributor.terminate());
  const [ready] = await once(contributor, 'message');
  const start = JSON.parse(ready.toString()).frame + 28800;
  const pcm = Buffer.alloc(9600 * 6); for (let i = 0; i < pcm.length; i += 3) pcm.writeIntLE(i % 2 ? -7654321 : 1234567, i, 3);
  contributor.send(encodeBackendMainInput(0, start, pcm));
  const deadline = Date.now() + 4000;
  while (!output.some(chunk => chunk.meta.startFrame === start) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  expect(output.length).toBeGreaterThan(1); expect(encodes).toBe(1);
  expect(output[0].meta.format).toBe('flac');
  // Rendert der Worker unter Last schon vor „Limiter aus“ den ersten Block, bleibt dessen Vorlauf (5 ms = 480
  // Frames) gewollt in der Ausgabe. Der Inhalt muss in beiden Fällen lückenlos und bytegenau sein.
  const lookaheadBytes = 480 * 6;
  const end = start + 9600 + 480;
  while (!output.some(chunk => chunk.meta.startFrame + chunk.meta.frames >= end) && Date.now() < deadline + 2000) await new Promise(resolve => setTimeout(resolve, 20));
  // Blockraster konfigurierbar (TODO 3.3): die 9600 Frames ab `start` können über mehrere Chunks verteilt sein.
  const covering = output.filter(chunk => chunk.meta.startFrame >= start && chunk.meta.startFrame < end);
  const raw = covering[0];
  expect(raw.meta.format).toBe('s24le'); expect(raw.meta.fallbackReason).toBe('encoder-delayed'); expect(raw.meta.encodeMs).toBeGreaterThan(80);
  expect(covering.every(chunk => chunk.meta.format === 's24le')).toBe(true); 
  expect(covering[0].meta.startFrame).toBe(start);
  const audio = Buffer.concat(covering.map(chunk => chunk.data));
  expect([0, lookaheadBytes]).toContain(audio.indexOf(pcm));
  for (let i = 1; i < output.length; i++) { expect(output[i].meta.sequence).toBe(output[i - 1].meta.sequence + 1); expect(output[i].meta.startFrame).toBe(output[i - 1].meta.startFrame + output[i - 1].meta.frames); }
});

it('keeps a valid contributor against duplicates and replaces it after authority changes', async () => {
  const server = createServer(); let owner = 'alice';
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(),
    authenticate: req => String(req.headers.cookie), authorize: access => access.principal === owner,
    encoding: 'pcm24',
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const url = `ws://127.0.0.1:${port}/api/main-audio?role=contributor&session=studio&plugin=eq`;
  const connect = (user: string) => { const ws = new WebSocket(url, { headers: { cookie: user } }); ws.on('error', () => {}); closers.push(() => ws.terminate()); return ws; };
  const old = connect('alice'); await once(old, 'message');
  const duplicate = connect('alice'); await new Promise<void>(resolve => duplicate.on('close', () => resolve()));
  expect(old.readyState).toBe(WebSocket.OPEN);
  owner = 'bob';
  const oldClosed = once(old, 'close');
  const replacement = connect('bob'); await once(replacement, 'message'); await oldClosed;
  expect(replacement.readyState).toBe(WebSocket.OPEN);
  const another = connect('bob'); await new Promise<void>(resolve => another.on('close', () => resolve()));
  expect(replacement.readyState).toBe(WebSocket.OPEN);
});

it('serializes packets while authorization is asynchronous', async () => {
  const server = createServer(); let calls = 0;
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(),
    authenticate: () => 'alice', authorize: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 15)); return true; }, encoding: 'pcm24',
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/main-audio?role=contributor&session=studio&plugin=eq`);
  ws.on('error', () => {}); closers.push(() => ws.terminate());
  const [ready] = await once(ws, 'message'); const frame = JSON.parse(ready.toString()).frame + 96000; // Main-Vorlauf 1 s wie der Publisher (Blockraster ist ≤ 100 ms)
  ws.send(encodeBackendMainInput(0, frame, new Uint8Array(6)));
  ws.send(encodeBackendMainInput(1, frame + 1, new Uint8Array(6)));
  await new Promise(resolve => setTimeout(resolve, 70));
  expect(ws.readyState).toBe(WebSocket.OPEN); expect(calls).toBeGreaterThanOrEqual(4);
});

it('closes output connections on worker crash, restarts Main for the next connection and stops a crash loop', async () => {
  const server=createServer();let crash: (()=>void)|undefined;
  const transport=attachBackendMainTransport(server,{ processorSnapshot: limiterOffProvider(),authenticate:()=> 'alice',authorize:()=>true,encoding:'pcm24',onWorkerCreated:w=>{crash=()=>w.testCrash();}});
  closers.push(()=>{transport.close();server.close();});server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`ws://127.0.0.1:${(server.address() as {port:number}).port}/api/main-audio?session=crash&role=pa`;
  const ws=new WebSocket(url);ws.on('error',()=>{});closers.push(()=>ws.terminate());await once(ws,'message');
  let current=ws;
  for(let restart=1;restart<=3;restart++){
    const closed=once(current,'close');crash!();const [code]=await closed;expect(code).toBe(1011);
    // Quelle und Empfänger kommen ohne Server-Neustart zurück, die neue Epoche nennt ihren Frame.
    current=new WebSocket(url);current.on('error',()=>{});const live=current;closers.push(()=>live.terminate());
    const chunk=new Promise<{sequence:number}>(resolve=>live.on('message',(data,binary)=>{if(!binary){const m=JSON.parse(data.toString());if(m.type==='chunk')resolve(m);}}));
    expect((await chunk).sequence).toBe(0);
  }
  // Vierter Absturz im Zeitfenster: gesperrt statt Endlosschleife.
  const closed=once(current,'close');crash!();await closed;
  const again=new WebSocket(url);again.on('error',()=>{});await new Promise<void>(resolve=>again.on('close',()=>resolve()));expect(again.readyState).toBe(WebSocket.CLOSED);
});

it('admits only one concurrent contributor across the async worker handshake', async()=>{
 const server=createServer();const transport=attachBackendMainTransport(server,{ processorSnapshot: limiterOffProvider(),authenticate:()=> 'alice',authorize:()=>true,encoding:'pcm24'});
 closers.push(()=>{transport.close();server.close();});server.listen(0,'127.0.0.1');await once(server,'listening');
 const url=`ws://127.0.0.1:${(server.address() as {port:number}).port}/api/main-audio?session=concurrent&role=contributor&plugin=song`;
 const sockets=[new WebSocket(url),new WebSocket(url)];for(const s of sockets){s.on('error',()=>{});closers.push(()=>s.terminate());}
 const admitted=await Promise.all(sockets.map(s=>new Promise<boolean>(resolve=>{s.once('message',()=>resolve(true));s.once('close',()=>resolve(false));s.once('error',()=>resolve(false));})));
 expect(admitted.filter(Boolean)).toHaveLength(1);expect(sockets.filter(s=>s.readyState===WebSocket.OPEN)).toHaveLength(1);
});

it('asks authorization once per receiver and block, and a revoke between blocks stops the next block', async () => {
  const server = createServer(); let receiverAllowed = true; let receiverCalls = 0;
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(),
    authenticate: () => 'user', encoding: 'pcm24',
    authorize: access => { if (access.role !== 'pa') return true; receiverCalls++; return receiverAllowed; },
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as {port: number}).port;
  const receiver = new WebSocket(`ws://127.0.0.1:${port}/api/main-audio?session=studio&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  const chunks: number[] = [];
  receiver.on('message', (data, binary) => { if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') chunks.push(m.sequence); } });
  await once(receiver, 'open');
  while (chunks.length < 3) await new Promise(resolve => setTimeout(resolve, 10));
  receiverAllowed = false; const allowedCalls = receiverCalls;
  const [code] = await once(receiver, 'close');
  expect(code).toBe(1008);
  // Erst nach dem Schließen zählen: vorher kann unter Last ein erlaubter Block noch zum Empfänger unterwegs sein.
  // Zwei Abfragen beim Verbinden, dann genau eine je Block; nach dem Widerruf eine abgelehnte und kein Block mehr.
  expect(chunks.length).toBe(allowedCalls - 2);
  expect(receiverCalls).toBe(allowedCalls + 1);
});

it('a source revoked between blocks is not published in the next block', async () => {
  const server = createServer(); let sourceAllowed = true; let revoked = false; let audible = 0; let sent = 0; let lateAudible = 0; let silentAfterRevoke = false; let headerFrames = 0; let loudFrames = 0;
  const transport = attachBackendMainTransport(server, { processorSnapshot: limiterOffProvider(),
    authenticate: () => 'user', encoding: 'pcm24',
    authorize: access => access.role === 'contributor' ? sourceAllowed : true,
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as {port: number}).port;
  const base = `ws://127.0.0.1:${port}/api/main-audio?session=studio`;
  const receiver = new WebSocket(`${base}&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  receiver.on('message', (data, binary) => { if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') { sent = m.startFrame + m.frames; headerFrames = m.frames; } return; } const loud = (data as Buffer).some(byte => byte !== 0); if (loud) loudFrames += headerFrames; if (!revoked) { if (loud) audible++; return; } if (!loud) silentAfterRevoke = true; else if (silentAfterRevoke) lateAudible++; });
  await once(receiver, 'open');
  const contributor = new WebSocket(`${base}&role=contributor&plugin=synth`); contributor.on('error', () => {}); closers.push(() => contributor.terminate());
  const [ready] = await once(contributor, 'message');
  const frame = Math.max(JSON.parse(ready.toString()).frame, sent);
  const pcm = Buffer.alloc(9600 * 6); for (let i = 0; i < pcm.length; i += 3) pcm.writeIntLE(100000, i, 3);
  for (let i = 0; i < 5; i++) contributor.send(encodeBackendMainInput(i, frame + 19200 + i * 9600, pcm));
  const deadline = Date.now() + 4000;
  while (!audible && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  expect(audible).toBeGreaterThan(0);
  sourceAllowed = false; revoked = true;
  await new Promise(resolve => setTimeout(resolve, 600));
  // Either the block is withheld (session fails closed) or the source is evicted; never released after the revoke.
  // Blocks published before the revoke may still sit in the receiver's socket buffer under load (same
  // process, 10 ms blocks); once the first post-revoke silent block arrives, nothing audible may follow.
  expect(lateAudible).toBe(0);
  // The revoke must actually cut the source: a post-revoke silent block arrives (the 0.5 s contribution
  // is far from its end) or the receiver is closed.
  expect(silentAfterRevoke || receiver.readyState !== WebSocket.OPEN).toBe(true);
  // ...and before the contribution's natural end (5 × 9600 frames), so the silence is not just its end.
  expect(loudFrames).toBeLessThan(5 * 9600);
});
