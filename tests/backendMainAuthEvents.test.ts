import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, expect, it } from 'vitest';
import { attachBackendMainTransport, type BackendMainAccess, type BackendMainAuthEvent } from '../server/backendMainTransport';
import { createSessionRuntime } from '../server/sessionRuntime';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';

// TODO 3.2: event-driven authorization cache for backend-Main publication.
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function setup(opts: { backstopMs?: number; confirm?: (a: BackendMainAccess<string>) => boolean } = {}) {
  const server = createServer(); const state = { allowed: true, calls: 0, revoked: false, grantsBefore: 0, grantsAfter: 0 };
  // Server-side boundary: every block the receiver gets passed exactly one authorization
  // decision (fresh authorize or cached fence). Count the grants before/after the revoke.
  const grant = (access: BackendMainAccess<string>, ok: boolean) => { if (ok && access.role === 'pa') { if (state.revoked) state.grantsAfter++; else state.grantsBefore++; } return ok; };
  const confirm = opts.confirm ?? (() => true);
  let invalidate: (event: BackendMainAuthEvent) => void = () => {};
  const transport = attachBackendMainTransport(server, {
    authenticate: () => 'user', encoding: 'pcm24',
    authorize: access => { if (access.role === 'pa') state.calls++; return grant(access, state.allowed); },
    authorizationEvents: fn => { invalidate = fn; return () => { invalidate = () => {}; }; },
    confirmCached: access => grant(access, confirm(access)),
    ...(opts.backstopMs ? { authorizationBackstopMs: opts.backstopMs } : {}),
  });
  closers.push(() => { transport.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const receiver = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/main-audio?session=studio&role=pa`);
  receiver.on('error', () => {}); closers.push(() => receiver.terminate());
  const chunks: number[] = [];
  receiver.on('message', (data, binary) => { if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') chunks.push(m.sequence); } });
  await once(receiver, 'open');
  while (chunks.length < 3) await sleep(5);
  return { state, receiver, chunks, invalidate: (e: BackendMainAuthEvent) => invalidate(e) };
}

// No block authorized after the revoke; every delivered chunk lies within the server-side
// grants before it (buffered pre-revoke blocks may still arrive at the receiver).
async function expectCutAtRevoke(state: { grantsBefore: number; grantsAfter: number }, receiver: WebSocket, chunks: number[]) {
  const [code] = await once(receiver, 'close');
  expect(code).toBe(1008);
  expect(state.grantsAfter).toBe(0);
  expect(chunks.length).toBeGreaterThan(0);
  expect(Math.max(...chunks) - chunks[0]! + 1).toBeLessThanOrEqual(state.grantsBefore);
}

it('steady state publishes many blocks without extra authorize calls', async () => {
  const { state, chunks } = await setup();
  const calls = state.calls, seen = chunks.length;
  while (chunks.length < seen + 20) await sleep(5);
  // Default backstop is 1 s; 20 blocks of 10 ms stay well inside one backstop window.
  expect(state.calls - calls).toBeLessThanOrEqual(1);
});

for (const type of ['lock-acquire', 'lock-release', 'lock-transfer', 'lock-expiry', 'delegation-started', 'delegation-revoked', 'delegation-expired-or-revoked', 'mode', 'session-leave', 'session-switch', 'unknown-event']) {
  it(`a revoke signalled by "${type}" stops the next block`, async () => {
    const { state, receiver, chunks, invalidate } = await setup();
    state.allowed = false; state.revoked = true; invalidate({ type });
    await expectCutAtRevoke(state, receiver, chunks);
  });
}

it('a failing synchronous fence (e.g. delegation expiry) stops the next block without an event', async () => {
  let fence = true;
  const { state, receiver, chunks } = await setup({ confirm: () => fence });
  state.allowed = false; fence = false; state.revoked = true;
  await expectCutAtRevoke(state, receiver, chunks);
});

it('the backstop re-validates a revoke that arrived without any event', async () => {
  const { state, receiver } = await setup({ backstopMs: 200 });
  const started = Date.now(); state.allowed = false;
  const [code] = await once(receiver, 'close');
  expect(code).toBe(1008);
  expect(Date.now() - started).toBeLessThan(1000);
});

it('the session runtime emits authority events for locks, modes, delegations and session switch', () => {
  const runtime = createSessionRuntime(); const events: string[] = [];
  closers.push(runtime.onAuthorityChange(reason => events.push(reason)));
  const s = runtime.session;
  s.acquireLock('song', 'alice'); s.acquireLock('song', 'alice'); // heartbeat emits nothing new
  s.transferLock('song', 'alice', 'bob'); s.releaseLock('song', 'bob');
  s.ensureHolder('mixer', ['alice']); s.releaseUserLocks('alice');
  s.acquireLock('eq', 'carol', Date.now() - 10_000, 1); s.sweepExpiredLocks();
  s.applyEvent({ id: 'e1', type: 'plugin-state', senderUserId: 'alice', pluginId: 'song', state: 'PRO' });
  s.acquireLock('song', 'alice');
  runtime.delegations.start('song', 'alice'); runtime.delegations.revoke('song');
  runtime.setSession(new AuthoritativeSession());
  runtime.session.acquireLock('drop', 'dave');
  expect(events.filter(e => e === 'lock-acquire').length).toBeGreaterThanOrEqual(3);
  for (const reason of ['lock-transfer', 'lock-release', 'lock-expiry', 'mode', 'delegation-started', 'delegation-revoked', 'session-switch']) expect(events).toContain(reason);
  expect(events.at(-1)).toBe('lock-acquire');
});
