import http from 'node:http';
import { io, type Socket } from 'socket.io-client';
import { describe, expect, it } from 'vitest';
import { DjHandoff, HANDOFF_LIMITS } from '../server/djHandoff';
import { createSessionRuntime } from '../server/sessionRuntime';
import { createRealtimeHub } from '../server/realtime';
import { deskTitleContributor } from '../server/backendMainProcessorControl';
import { sanitizeDropPlan, type DropPlan } from '../src/core/session/djHandoff';

const A = { channel: 0, url: '/api/media/uploads/a.wav', name: 'Lied A' };
const B = { channel: 1, url: '/api/media/uploads/b.wav', name: 'Lied B' };
const onDesk = (...refs: (typeof A)[]) => ({ bpm: 120, titles: refs.map((r) => ({ ...r, playing: true, position: 3, rate: 1 })) });
const split = (seed = 1): DropPlan => ({ kind: 'split', seed, style: 'riser', buildBars: 4, dropBars: 4, target: A });
const audio = (n: number) => ({ origin: 'voice', title: `Stimme ${n}`, audio: { url: `/api/media/uploads/v${n}.wav`, name: `Stimme ${n}`, seconds: 2 } });

function harness() {
  const owners: Record<string, string | null> = { mixer: 'dj', drop: 'dropper', voice: 'singer' };
  const modes: Record<string, string> = { drop: 'PRO' };
  let now = 1_000_000, changes = 0;
  const h = new DjHandoff({
    ownerOf: (id) => owners[id] ?? null, modeOf: (id) => modes[id], now: () => now, onChange: () => { changes += 1; },
    delegationValid: (id, generation, user) => id === 'drop' && generation === 'gen-1' && user === 'dropper',
  });
  h.setDesk('dj', onDesk(A, B));
  return { h, owners, modes, tick: (ms: number) => { now += ms; h.sweep(); }, changes: () => changes, status: (id: string) => h.state().entries.find((e) => e.id === id) };
}
const propose = (h: DjHandoff, user: string, plan: DropPlan, extra = {}) => h.propose(user, { origin: 'drop', title: 'Drop', plan, ...extra });

describe('„Für den DJ“: Rechte und Lebensdauer', () => {
  it('nur Halter oder gültige Delegation schlägt vor', () => {
    const { h, owners, modes } = harness();
    expect(propose(h, 'fremd', split())).toEqual({ ok: false, reason: 'not-holder' });
    expect(propose(h, 'dj', split())).toEqual({ ok: false, reason: 'not-holder' });
    expect(propose(h, 'dropper', split()).ok).toBe(true);
    owners.drop = null; modes.drop = 'AUTO_AI';
    expect(propose(h, 'dropper', split(2)).ok).toBe(false);
    expect(propose(h, 'dropper', split(2), { delegationGeneration: 'alt' }).ok).toBe(false);
    expect(propose(h, 'dropper', split(2), { delegationGeneration: 'gen-1' }).ok).toBe(true);
    modes.drop = 'OFF'; owners.drop = 'dropper';
    expect(propose(h, 'dropper', split(3)).ok).toBe(false);
  });

  it('nur der mixerMONK-Halter entscheidet, und genau einmal', () => {
    const { h, owners, status } = harness();
    const p = propose(h, 'dropper', split());
    if (!p.ok) throw new Error(p.reason);
    expect(h.decide('dropper', p.entry.id, true)).toEqual({ ok: false, reason: 'not-dj' });
    expect(h.decide('fremd', p.entry.id, true)).toEqual({ ok: false, reason: 'not-dj' });
    expect(status(p.entry.id)?.status).toBe('open');
    expect(h.decide('dj', p.entry.id, true).ok).toBe(true);
    expect(h.decide('dj', p.entry.id, true)).toEqual({ ok: false, reason: 'already-decided' });
    expect(h.decide('dj', p.entry.id, false)).toEqual({ ok: false, reason: 'already-decided' });
    owners.mixer = 'neu';
    expect(h.decide('dj', p.entry.id, true)).toEqual({ ok: false, reason: 'not-dj' });
  });

  it('verfällt sichtbar, wenn der Titel wechselt, dropMONK ausgeht oder der DJ wechselt', () => {
    const one = harness();
    const p = propose(one.h, 'dropper', split());
    if (!p.ok) throw new Error(p.reason);
    one.h.setDesk('dj', onDesk({ ...A, url: '/api/media/uploads/anders.wav' }, B));
    expect(one.status(p.entry.id)).toMatchObject({ status: 'expired', reason: 'Titel gewechselt' });
    expect(one.h.decide('dj', p.entry.id, true)).toEqual({ ok: false, reason: 'expired' });
    expect(propose(one.h, 'dropper', split())).toEqual({ ok: false, reason: 'title-gone' });

    const two = harness();
    const q = propose(two.h, 'dropper', split());
    if (!q.ok) throw new Error(q.reason);
    two.modes.drop = 'OFF'; two.tick(1);
    expect(two.status(q.entry.id)).toMatchObject({ status: 'expired', reason: 'dropMONK ist aus' });

    const three = harness();
    const r = propose(three.h, 'dropper', split());
    if (!r.ok) throw new Error(r.reason);
    three.owners.mixer = 'neu'; three.tick(1);
    expect(three.h.state().desk).toBeNull();
    expect(three.status(r.entry.id)?.status).toBe('expired');
  });

  it('nur der Mixer-Halter meldet das Pult; Geräte-Adressen kommen nicht hinein', () => {
    const { h } = harness();
    expect(h.setDesk('dropper', onDesk())).toBe(false);
    expect(h.state().desk?.titles).toHaveLength(2);
    h.setDesk('dj', onDesk({ ...A, url: 'blob:http://localhost/x' }, B));
    expect(h.state().desk?.titles.map((t) => t.channel)).toEqual([1]);
  });

  it('Audio: nur Server-Adresse mit Länge, keine Doppel, begrenzt, verfällt nicht mit dropMONK', () => {
    const { h, modes, tick } = harness();
    expect(h.propose('dj', audio(1))).toEqual({ ok: false, reason: 'not-holder' });
    expect(h.propose('singer', { ...audio(1), audio: { ...audio(1).audio, url: 'blob:http://x/1' } })).toEqual({ ok: false, reason: 'invalid' });
    expect(h.propose('singer', { ...audio(1), audio: { ...audio(1).audio, seconds: 0 } })).toEqual({ ok: false, reason: 'invalid' });
    expect(h.propose('singer', audio(1)).ok).toBe(true);
    expect(h.propose('singer', audio(1)).ok).toBe(true);
    expect(h.state().entries).toHaveLength(1);
    modes.drop = 'OFF'; tick(1);
    expect(h.state().entries[0].status).toBe('open');
    for (let i = 2; i < 60; i++) h.propose('singer', audio(i));
    expect(h.state().entries).toHaveLength(HANDOFF_LIMITS.audio);
    expect(h.state().entries.at(-1)?.title).toBe('Stimme 59');
    tick(HANDOFF_LIMITS.audioMs + 1);
    expect(h.state().entries).toHaveLength(0);
  });

  it('offene Drops sind begrenzt und laufen nach zehn Minuten ab', () => {
    const { h, tick } = harness();
    for (let i = 0; i < 20; i++) propose(h, 'dropper', split(i));
    const open = () => h.state().entries.filter((e) => e.status === 'open');
    expect(open()).toHaveLength(HANDOFF_LIMITS.openDrops);
    tick(HANDOFF_LIMITS.dropMs + 1);
    expect(open()).toHaveLength(0);
    tick(HANDOFF_LIMITS.doneMs + 1);
    expect(h.state().entries).toHaveLength(0);
  });

  it('prüft Pläne auf Grenzen und Unbekanntes', () => {
    expect(sanitizeDropPlan({ ...split(), dropBars: 1e9 })).toBeNull();
    expect(sanitizeDropPlan({ ...split(), style: 'x' })).toBeNull();
    expect(sanitizeDropPlan({ kind: 'overlay', seed: 1, bars: 8, target: A, source: { url: A.url, name: 'gleich' } })).toBeNull();
    expect(sanitizeDropPlan({ kind: 'crossfade', from: A, to: A, bars: 8 })).toBeNull();
    expect(sanitizeDropPlan({ ...split(), extra: 'weg' })).toEqual(split());
  });
});

const event = (socket: Socket, name: string) => new Promise<any>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${name} timeout`)), 5000);
  socket.once(name, (data) => { clearTimeout(timer); resolve(data); });
});
const ask = (socket: Socket, name: string, data: object) => new Promise<any>((resolve) => socket.emit(name, data, resolve));

it('über echte Verbindungen: Vorschlag, fremde Freigabe abgewiesen, DJ nimmt an, Nachzügler sieht den Stand', async () => {
  const runtime = createSessionRuntime(), server = http.createServer();
  const hub = await createRealtimeHub(server, { sessionRuntime: runtime, pluginLockTtlMs: 60000, addServerAudit: () => {}, resolveSessionMainOutUserId: () => runtime.session.lockOwner('mixer') ?? '',
    studioTokenMissing: false, studioAuthOpen: true, studioAccessToken: '', studioSessionSecret: '', safeTokenEqual: () => false,
    looksLikeStudioSession: () => false, verifyStudioSession: async () => false, log: () => {}, warn: () => {} });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as import('node:net').AddressInfo;
  const sockets: Socket[] = [];
  const join = async (userId: string, mode = 'member') => {
    const socket = io(`http://127.0.0.1:${port}`, { path: '/webrtc-signaling/', transports: ['websocket'], forceNew: true, autoConnect: false });
    sockets.push(socket);
    const connected = event(socket, 'connect'); socket.connect(); await connected;
    const first = mode === 'member' ? event(socket, 'dj-handoff') : event(socket, 'session-members');
    socket.emit('join-session', { userId, mode });
    return { socket, first: await first };
  };
  try {
    const dj = (await join('dj')).socket, dropper = (await join('dropper')).socket;
    await expect.poll(() => runtime.session.lockOwner('mixer')).toBe('dj');
    const locked = event(dropper, 'plugin-lock'); dropper.emit('plugin-lock', { pluginId: 'drop' }); await locked;
    dropper.emit('plugin-state', { pluginId: 'drop', state: 'PRO', eventId: 'e1', sequence: 1 });
    await expect.poll(() => runtime.session.snapshot().modules.drop?.state).toBe('PRO');
    // Ohne das Ja des DJ darf der dropMONK-Halter seinen Bus gar nicht an den Main liefern.
    expect(deskTitleContributor(runtime.session, 'drop')).toBe('dj');
    const desk = event(dropper, 'dj-handoff'); dj.emit('dj-handoff-desk', onDesk(A, B));
    expect((await desk).desk.titles).toHaveLength(2);
    // Eine mitgeschickte Kennung zählt nicht: der Server nimmt die des Sockets.
    expect(await ask(dj, 'dj-handoff-propose', { origin: 'drop', plan: split(), userId: 'dropper' })).toMatchObject({ ok: false, reason: 'not-holder' });
    const seen = event(dj, 'dj-handoff');
    const made = await ask(dropper, 'dj-handoff-propose', { origin: 'drop', title: 'Drop 1', plan: split() });
    expect(made).toMatchObject({ ok: true, entry: { by: 'dropper', status: 'open' } });
    expect((await seen).entries[0].title).toBe('Drop 1');
    expect(await ask(dropper, 'dj-handoff-decide', { id: made.entry.id, accept: true })).toMatchObject({ ok: false, reason: 'not-dj' });
    expect((await join('spaeter')).first.entries[0].id).toBe(made.entry.id);
    const speaker = (await join('box', 'master-out')).socket;
    expect(await ask(speaker, 'dj-handoff-decide', { id: made.entry.id, accept: true })).toMatchObject({ ok: false, reason: 'forbidden' });
    expect(await ask(dj, 'dj-handoff-decide', { id: made.entry.id, accept: true })).toMatchObject({ ok: true, entry: { status: 'approved' } });
    expect(await ask(dj, 'dj-handoff-decide', { id: made.entry.id, accept: true })).toMatchObject({ ok: false, reason: 'already-decided' });
  } finally {
    sockets.forEach((s) => s.disconnect()); await hub.close(); hub.io.close(); runtime.stop();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
