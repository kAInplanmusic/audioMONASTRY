import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, expect, it } from 'vitest';
import { attachBackendMainTransport } from '../server/backendMainTransport';
import { encodeBackendMainInput } from '../src/core/transport/backendMainProtocol';
import { limiterOff } from './fixtures/limiterOff';

// R10-Beweis 2026-12-16: ein Epochenwechsel eines aktiven Prozessors (z. B. masterMONK-Modus
// erneut gesendet, Halterwechsel) beendete den ganzen Main für alle Hörer (R14-FATAL, 1011).
// Soll: der unter der alten Berechtigung gerenderte Block wird nie veröffentlicht, Main lebt weiter.
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });

async function start(epoch: () => string) {
  const server = createServer();
  const transport = attachBackendMainTransport(server, { encoding: 'pcm24', authenticate: () => 'dj', authorize: () => true,
    processorSnapshot: () => limiterOff({ master: { active: true, parameters: {}, epoch: epoch() } }) });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const receiver = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/main-audio?session=studio&role=pa`);
  receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  const state = { chunks: 0, closed: null as number | null };
  receiver.on('message', (data, binary) => { if (!binary && JSON.parse(data.toString()).type === 'chunk') state.chunks++; });
  receiver.on('close', code => { state.closed = code; });
  await once(receiver, 'open');
  return state;
}

it('withholds every block whose processor epoch is no longer current, without ending Main', async () => {
  let calls = 0;
  const state = await start(() => `e${calls++}`); // jede Abfrage eine neue Epoche: kein Block ist je aktuell
  // Der Worker rendert den allerersten Block ggf. vor seinem ersten Snapshot (kein Prozessor aktiv,
  // also keine Berechtigung, die veralten könnte) – das ist kein Fehler und war die Ursache des
  // Wackelns (2026-12-16). Danach darf kein Block mehr veröffentlicht werden.
  await new Promise(resolve => setTimeout(resolve, 150));
  const startup = state.chunks;
  expect(startup).toBeLessThanOrEqual(1);
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(state.chunks).toBe(startup);
  expect(state.closed).toBeNull();
});

it('keeps publishing after a processor epoch change (handover/mode re-send)', async () => {
  let epoch = 'a';
  const state = await start(() => epoch);
  await new Promise(resolve => setTimeout(resolve, 400));
  const before = state.chunks; expect(before).toBeGreaterThan(0);
  epoch = 'b';
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(state.closed).toBeNull();
  expect(state.chunks).toBeGreaterThan(before + 10);
});

it('a revoked source whose stream already closed loses its queued audio instead of muting Main for its lead', async () => {
  const server = createServer(); let sourceAllowed = true; let sent = 0;
  const transport = attachBackendMainTransport(server, { encoding: 'pcm24', authenticate: () => 'user',
    authorize: access => access.role === 'contributor' ? sourceAllowed : true,
    processorSnapshot: () => limiterOff({}) });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/main-audio?session=studio`;
  const receiver = new WebSocket(`${base}&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  const chunks: Array<{ at: number; loud: boolean }> = []; let pendingAt = 0;
  receiver.on('message', (data, binary) => {
    if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') { sent = m.startFrame + m.frames; pendingAt = Date.now(); } return; }
    chunks.push({ at: pendingAt, loud: (data as Buffer).some(byte => byte !== 0) });
  });
  await once(receiver, 'open');
  const contributor = new WebSocket(`${base}&role=contributor&plugin=synth`); contributor.on('error', () => {});
  const [ready] = await once(contributor, 'message');
  const frame = Math.max(JSON.parse(ready.toString()).frame, sent);
  // ~1 s Vorlauf in der Warteschlange (wie der Contributor-Main-Vorlauf), dann reguläres Schließen.
  const pcm = Buffer.alloc(9600 * 6); for (let i = 0; i < pcm.length; i += 3) pcm.writeIntLE(100000, i, 3);
  for (let i = 0; i < 12; i++) contributor.send(encodeBackendMainInput(i, frame + 9600 + i * 9600, pcm));
  const deadline = Date.now() + 4000;
  while (!chunks.some(c => c.loud) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  expect(chunks.some(c => c.loud)).toBe(true);
  contributor.close(); await once(contributor, 'close');
  sourceAllowed = false; const revokedAt = Date.now();
  // The worker can already have rendered blocks queued for publication before the revoke
  // reaches it. Those blocks are withheld until the reset acknowledgement boundary; allow
  // that bounded in-flight window to drain before asserting that Main resumes with silence.
  await new Promise(resolve => setTimeout(resolve, 2000));
  const after = chunks.filter(c => c.at >= revokedAt + 150);
  // Main läuft weiter (Blöcke kommen), und die widerrufene Quelle ist darin nicht mehr hörbar.
  expect(after.length).toBeGreaterThan(10);
  expect(after.some(c => c.loud)).toBe(false);
  expect(receiver.readyState).toBe(WebSocket.OPEN);
});

// TODO 3.2 Rest: Widerruf während eines laufenden Blocks (hier: während des Encodings).
// Der unter der widerrufenen Berechtigung gerenderte Quellbeitrag darf nie veröffentlicht
// werden; Main läuft für die übrigen Hörer weiter (nur dieser Block wird zurückgehalten).
for (const kind of ['event', 'fence'] as const) {
  it(`a revoke during an in-flight block (${kind}) withholds that block and keeps Main alive`, async () => {
    const server = createServer(); let allowed = true, fence = true, armed = true, revokedAtBlock = -1;
    let invalidate: () => void = () => {};
    const transport = attachBackendMainTransport(server, { encoding: 'flac', authenticate: () => 'user',
      authorize: access => access.role === 'contributor' ? allowed : true,
      authorizationEvents: fn => { invalidate = () => fn({ type: 'lock-release', plugin: 'synth' }); return () => {}; },
      confirmCached: access => access.role !== 'contributor' || fence,
      processorSnapshot: () => limiterOff({}),
      // Testencoder: Nutzlast = PCM (prüfbar). Beim ersten hörbaren Block wird mitten im Block widerrufen.
      encodeFlac: async pcm => {
        if (armed && pcm.some(b => b !== 0)) {
          armed = false; revokedAtBlock = 1;
          allowed = false;
          if (kind === 'event') invalidate(); else fence = false; // fence: Delegationsablauf ohne Ereignis
        }
        return pcm;
      } });
    closers.push(() => { transport.close(); server.close(); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/main-audio?session=studio`;
    const receiver = new WebSocket(`${base}&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
    let payloads = 0, loud = 0, closedCode: number | null = null, sent = 0;
    receiver.on('message', (data, binary) => {
      if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') sent = m.startFrame + m.frames; return; }
      payloads++; if ((data as Buffer).some(b => b !== 0)) loud++;
    });
    receiver.on('close', code => { closedCode = code; });
    await once(receiver, 'open');
    const contributor = new WebSocket(`${base}&role=contributor&plugin=synth`); contributor.on('error', () => {});
    const [ready] = await once(contributor, 'message');
    const frame = Math.max(JSON.parse(ready.toString()).frame, sent);
    const pcm = Buffer.alloc(960 * 6); for (let i = 0; i < pcm.length; i += 3) pcm.writeIntLE(100000, i, 3);
    for (let i = 0; i < 40; i++) contributor.send(encodeBackendMainInput(i, frame + 96000 + i * 960, pcm));
    const deadline = Date.now() + 4000;
    while (revokedAtBlock < 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
    expect(revokedAtBlock).toBe(1);
    const before = payloads;
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(loud).toBe(0);                                  // nie ein Block mit dem widerrufenen Beitrag
    expect(payloads).toBeGreaterThan(before + 10);         // Main läuft weiter
    expect(closedCode).toBeNull();
    expect(receiver.readyState).toBe(WebSocket.OPEN);
  });
}
