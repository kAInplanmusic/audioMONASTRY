/**
 * AM-13 · Rollenmatrix mit vier Identitäten über echte Socket.IO-Verbindungen
 * gegen die echte Echtzeit-Schicht. Die Kennung kommt wie im Betrieb aus dem
 * signierten Session-Token, nicht aus dem Client-Payload. Regeln: AGENTS.md 2.2.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as ioClient, type Socket } from 'socket.io-client';
import { createSessionRuntime, type SessionRuntime } from '../server/sessionRuntime';
import { createRealtimeHub, type RealtimeHub } from '../server/realtime';
import { looksLikeStudioSession, signStudioSession, verifyStudioSession } from '../src/core/session/studioSession';

const SECRET = 'rollenmatrix-secret-0123456789abc';
const DJ = 'dj0000000001', ANNA = 'anna00000002', BEN = 'ben000000003', CLEO = 'cleo00000004';
const GRACE_MS = 300;

/** Was ein reines Ausgabegerät für seine Aufgabe braucht: eigener Platz, Mixer-Halter, Verbindungsaufbau. */
const OUTPUT_EVENTS = new Set(['session-identity', 'session-members', 'main-out-owner', 'peer-joined', 'peer-left',
  'session-reset', 'output-probe', 'output-busy', 'offer', 'answer', 'ice-candidate']);

type Peer = { socket: Socket; events: Array<{ name: string; data: any }> };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const until = async (what: string, pred: () => boolean, timeoutMs = 4_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (pred()) return; await wait(10); }
  throw new Error(`Zeit abgelaufen: ${what}`);
};

describe('AM-13 Rollenmatrix (vier Identitäten, zwei Ausgänge)', () => {
  let server: http.Server, hub: RealtimeHub, runtime: SessionRuntime, baseUrl: string;
  const sockets: Socket[] = [];

  const boot = async (lockTtlMs = 60_000) => {
    delete process.env.REDIS_URL;
    server = http.createServer();
    runtime = createSessionRuntime({ log: () => {}, lockTtlMs, lockSweepMs: 1_000 });
    runtime.start();
    hub = await createRealtimeHub(server, {
      sessionRuntime: runtime, addServerAudit: () => {}, pluginLockTtlMs: lockTtlMs, reconnectGraceMs: GRACE_MS,
      resolveSessionMainOutUserId: () => runtime.session.lockOwner('mixer') ?? '',
      studioTokenMissing: false, studioAuthOpen: false, studioAccessToken: 'master-token-not-used-here-000000', studioSessionSecret: SECRET,
      safeTokenEqual: (a, b) => a === b, looksLikeStudioSession, verifyStudioSession, log: () => {}, warn: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const shutdown = async () => {
    for (const s of sockets.splice(0)) s.disconnect();
    await hub.close();
    await new Promise<void>((resolve) => hub.io.close(() => resolve()));
    runtime.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  beforeEach(() => boot(), 30_000);
  afterEach(shutdown);

  const connect = async (sub: string): Promise<Peer> => {
    const token = await signStudioSession(SECRET, { ttlS: 600, sub });
    const socket = ioClient(baseUrl, { path: '/webrtc-signaling/', transports: ['websocket'], forceNew: true, reconnection: false,
      extraHeaders: { cookie: `studio=${encodeURIComponent(token)}; studio-name=${sub.slice(0, 4)}` } });
    sockets.push(socket);
    const peer: Peer = { socket, events: [] };
    socket.onAny((name: string, data: unknown) => { peer.events.push({ name, data }); });
    await new Promise<void>((resolve, reject) => { socket.once('connect', () => resolve()); socket.once('connect_error', reject); });
    return peer;
  };
  /** Behauptet absichtlich eine fremde Kennung: es zählt nur das Token. */
  const join = async (sub: string, mode = 'member'): Promise<Peer> => {
    const peer = await connect(sub);
    peer.socket.emit('join-session', { userId: DJ, mode });
    await until(`Beitritt ${sub}`, () => peer.events.some((e) => e.name === 'session-members'));
    return peer;
  };
  const four = async () => {
    const dj = await join(DJ);
    await until('Mixer-Halter', () => owner('mixer') === DJ);
    return { dj, anna: await join(ANNA), ben: await join(BEN), cleo: await join(CLEO) };
  };
  const owner = (id: string) => runtime.session.lockOwner(id);
  const settings = (id: string) => runtime.session.getPluginSettings(id)?.settings;
  const mode = (id: string) => runtime.session.snapshot().modules[id]?.state;
  const ask = (p: Peer, event: string, data: object) => p.socket.timeout(4_000).emitWithAck(event, data) as Promise<any>;
  const lock = async (p: Peer, sub: string, id: string) => { p.socket.emit('plugin-lock', { pluginId: id }); await until(`${sub} hält ${id}`, () => owner(id) === sub); };
  /** Alles vorher Gesendete dieses Sockets ist danach beim Server verarbeitet. */
  const drained = async (...peers: Peer[]) => { for (const p of peers) await ask(p, 'clock-ping', { t0: 1 }); await wait(30); };
  const cut = (p: Peer) => (p.socket.io.engine as unknown as { transport: { ws: { terminate: () => void } } }).transport.ws.terminate();

  it('lässt je Plugin nur den Halter schreiben und das Main nur den Mixer-Halter', async () => {
    const { dj, anna, ben, cleo } = await four();
    const all: Array<[string, Peer]> = [[DJ, dj], [ANNA, anna], [BEN, ben], [CLEO, cleo]];
    await lock(anna, ANNA, 'eq');
    await lock(ben, BEN, 'dsp');

    for (const [target, holder] of [['mixer', DJ], ['eq', ANNA], ['dsp', BEN]] as const) {
      for (const [sub, peer] of all) {
        const label = `${sub} -> ${target}`;
        const allowed = sub === holder;
        peer.events.length = 0;
        const marker = `${sub}:${target}`;
        peer.socket.emit('plugin-settings', { pluginId: target, settings: { marker } });
        peer.socket.emit('plugin-lock', { pluginId: target });
        peer.socket.emit('plugin-state', { pluginId: target, state: 'PRO' });
        const grant = allowed ? null : await ask(peer, 'plugin-delegation-request', { action: 'start', pluginId: target });
        await drained(peer);
        const names = peer.events.map((e) => e.name);
        expect((settings(target) as any)?.marker === marker, `${label} Einstellungen`).toBe(allowed);
        expect(names.includes('plugin-settings-rejected'), `${label} Absage Einstellungen`).toBe(!allowed);
        expect(names.includes('plugin-lock-denied'), `${label} Absage Sperre`).toBe(!allowed);
        expect(names.includes('rbac-denied'), `${label} Absage Modus`).toBe(!allowed);
        if (grant) expect(grant.ok, `${label} KI-Delegation`).toBe(false);
        expect(owner(target), `${label} Halter unverändert`).toBe(holder);
        // Undo darf ebenfalls nur der Halter; Fremde bekommen eine Absage.
        peer.events.length = 0;
        peer.socket.emit('plugin-undo', { pluginId: target });
        await drained(peer);
        if (!allowed) expect(peer.events.find((e) => e.name === 'plugin-undo-rejected')?.data.reason, `${label} Undo`).toBe('not-owner');
        if (allowed) { peer.socket.emit('plugin-settings', { pluginId: target, settings: { marker: 'halter' } }); await drained(peer); }
        else expect((settings(target) as any)?.marker, `${label} Stand unverändert`).not.toBe(marker);
      }
    }
    for (const [sub, peer] of all) {
      peer.events.length = 0;
      peer.socket.emit('main-out-update', { param: 'masterVolumeDb', value: -6 });
      peer.socket.emit('plugin-lock-transfer', { pluginId: 'mixer', toUserId: sub });
      await drained(peer);
      expect(peer.events.some((e) => e.name === 'main-out-update'), `${sub} Main-Wert`).toBe(sub === DJ);
      expect(peer.events.some((e) => e.name === 'plugin-lock-transfer-denied'), `${sub} Mixer an sich selbst`).toBe(true);
      expect(owner('mixer')).toBe(DJ);
    }
  }, 30_000);

  it('gibt den Mixer nur per Übergabe weiter; danach wechselt das Main-Recht sofort', async () => {
    const { dj, anna } = await four();
    dj.socket.emit('plugin-unlock', { pluginId: 'mixer' });
    dj.socket.emit('plugin-state', { pluginId: 'mixer', state: 'OFF' });
    await drained(dj);
    expect(owner('mixer')).toBe(DJ);
    expect(mode('mixer')).not.toBe('OFF');
    dj.socket.emit('plugin-lock-transfer', { pluginId: 'mixer', toUserId: 'unbekannt' });
    await drained(dj);
    expect(owner('mixer')).toBe(DJ);
    dj.socket.emit('plugin-lock-transfer', { pluginId: 'mixer', toUserId: ANNA });
    await until('Übergabe', () => owner('mixer') === ANNA);
    dj.events.length = 0; anna.events.length = 0;
    dj.socket.emit('main-out-update', { param: 'masterVolumeDb', value: -3 });
    anna.socket.emit('main-out-update', { param: 'masterVolumeDb', value: -9 });
    await drained(dj, anna);
    expect(dj.events.some((e) => e.name === 'rbac-denied')).toBe(true);
    expect(anna.events.find((e) => e.name === 'main-out-update')?.data.value).toBe(-9);
    expect((await ask(dj, 'plugin-takeover-request', { pluginId: 'eq' })).reason).toBe('not-dj');
  }, 20_000);

  it('lässt nur den Mixer-Halter eine Übernahme verlangen; nur der Gefragte antwortet', async () => {
    const { dj, anna, ben, cleo } = await four();
    await lock(anna, ANNA, 'eq');
    await lock(ben, BEN, 'dsp');
    for (const p of [anna, ben, cleo]) expect(await ask(p, 'plugin-takeover-request', { pluginId: 'dsp' })).toMatchObject({ outcome: 'denied', reason: 'not-dj' });
    const asked = await ask(dj, 'plugin-takeover-request', { pluginId: 'eq' });
    expect(asked.outcome).toBe('pending');
    for (const p of [dj, ben, cleo]) expect((await ask(p, 'plugin-takeover-accept', { requestId: asked.requestId })).ok).toBe(false);
    expect((await ask(anna, 'plugin-takeover-reject', { requestId: asked.requestId })).ok).toBe(true);
    expect(owner('eq')).toBe(ANNA);
    const second = await ask(dj, 'plugin-takeover-request', { pluginId: 'dsp' });
    await until('5-s-Frist', () => owner('dsp') === DJ, 7_000);
    expect(second.outcome).toBe('pending');
    for (const p of [anna, ben, cleo]) expect((await ask(p, 'plugin-takeover-return', { pluginId: 'dsp' })).ok).toBe(false);
    expect((await ask(dj, 'plugin-takeover-return', { pluginId: 'dsp' })).outcome).toBe('returned');
    expect(owner('dsp')).toBe(BEN);
  }, 20_000);

  it('beendet beim Verlassen des Mixer-Halters offene Fragen und gibt Übernommenes zurück', async () => {
    const { dj, anna, ben } = await four();
    await lock(anna, ANNA, 'eq');
    await lock(ben, BEN, 'dsp');
    const taken = await ask(dj, 'plugin-takeover-request', { pluginId: 'dsp' });
    await ask(ben, 'plugin-takeover-accept', { requestId: taken.requestId });
    expect(owner('dsp')).toBe(DJ);
    await ask(dj, 'plugin-takeover-request', { pluginId: 'eq' });
    dj.socket.emit('leave-session');
    await until('Mixer neu vergeben', () => owner('mixer') === ANNA);
    // Die Gefragte erfährt, dass die Frage erledigt ist (ihr Dialog schließt).
    await until('Frage beendet', () => anna.events.some((e) => e.name === 'plugin-takeover-result' && e.data.pluginId === 'eq' && e.data.outcome === 'denied'));
    expect(owner('dsp')).toBe(BEN);
    await wait(5_300); // die 5-s-Frist der offenen Frage läuft ins Leere
    expect(owner('eq')).toBe(ANNA);
  }, 20_000);

  it('gibt dem DJ nach Übergabe des Mixers keine Übernahme mehr per Fristablauf', async () => {
    const { dj, anna, ben } = await four();
    await lock(anna, ANNA, 'eq');
    await ask(dj, 'plugin-takeover-request', { pluginId: 'eq' });
    dj.socket.emit('plugin-lock-transfer', { pluginId: 'mixer', toUserId: BEN });
    await until('Übergabe', () => owner('mixer') === BEN);
    await wait(5_300);
    expect(owner('eq')).toBe(ANNA);
    expect(ben.events.some((e) => e.name === 'main-out-owner')).toBe(true);
  }, 20_000);

  it('ein Ausgabegerät mit derselben Kennung nimmt dem DJ beim Schließen nichts weg', async () => {
    const { dj, ben } = await four();
    await lock(ben, BEN, 'dsp');
    const taken = await ask(dj, 'plugin-takeover-request', { pluginId: 'dsp' });
    await ask(ben, 'plugin-takeover-accept', { requestId: taken.requestId });
    const beamer = await join(DJ, 'visual-out');
    beamer.socket.disconnect();
    await wait(150);
    expect(owner('dsp')).toBe(DJ);
    expect(owner('mixer')).toBe(DJ);
  }, 20_000);

  it('Verlassen gibt Sperren frei, Abriss hält sie kurz, Wiederkehr bekommt den vollen Stand', async () => {
    const { anna, ben, cleo } = await four();
    await lock(anna, ANNA, 'eq');
    await lock(ben, BEN, 'dsp');
    ben.socket.emit('plugin-settings', { pluginId: 'dsp', settings: { cutoff: 1234 } });
    await drained(ben);
    anna.socket.emit('leave-session');
    await until('eq frei', () => owner('eq') === null);
    anna.socket.emit('plugin-lock', { pluginId: 'eq' });
    await drained(anna);
    expect(owner('eq')).toBeNull();
    cut(ben);
    await until('Server sieht den Abriss', () => cleo.events.some((e) => e.name === 'peer-left' && e.data.userId === BEN));
    expect(owner('dsp')).toBe(BEN);
    cleo.socket.emit('plugin-settings', { pluginId: 'dsp', settings: { cutoff: 1 } });
    await drained(cleo);
    const back = await join(BEN);
    await wait(GRACE_MS + 100);
    expect(owner('dsp')).toBe(BEN);
    const state = back.events.find((e) => e.name === 'session-state')!.data;
    expect(state.pluginSettings.dsp.settings).toEqual({ cutoff: 1234 });
    expect(state.locks.find((l: any) => l.objectId === 'dsp').ownerId).toBe(BEN);
    cut(back);
    await until('Frist abgelaufen', () => owner('dsp') === null);
    await lock(cleo, CLEO, 'dsp');
  }, 20_000);

  it('widerruft die KI-Delegation bei Übernahme, Verlassen und Ablauf und weist alte Schreibvorgänge ab', async () => {
    const { anna, ben, cleo, dj } = await four();
    const delegate = async (p: Peer, sub: string, id: string) => {
      await lock(p, sub, id);
      const granted = await ask(p, 'plugin-delegation-request', { action: 'start', pluginId: id });
      expect(granted.ok).toBe(true);
      expect(owner(id)).toBeNull();
      return granted.record.generationId as string;
    };
    const staleWrite = async (p: Peer, id: string, generation: string) => {
      p.events.length = 0;
      p.socket.emit('plugin-settings', { pluginId: id, settings: { stale: true }, delegationGeneration: generation });
      await drained(p);
      expect(p.events.some((e) => e.name === 'plugin-settings-rejected'), id).toBe(true);
      expect((settings(id) as any)?.stale).toBeUndefined();
    };
    // Übernahme durch einen neuen Halter
    const effect = await delegate(anna, ANNA, 'effect');
    for (const p of [dj, ben, cleo]) {
      expect((await ask(p, 'plugin-delegation-request', { action: 'validate', pluginId: 'effect', generationId: effect, target: 'effect' })).ok).toBe(false);
      expect((await ask(p, 'plugin-delegation-request', { action: 'revoke', pluginId: 'effect', generationId: effect })).ok).toBe(false);
      expect((await ask(p, 'plugin-delegation-request', { action: 'hand-back', pluginId: 'effect', generationId: effect })).ok).toBe(false);
      await staleWrite(p, 'effect', effect);
    }
    await lock(cleo, CLEO, 'effect');
    await staleWrite(anna, 'effect', effect);
    // ausdrücklicher Widerruf durch den Auftraggeber
    const sound = await delegate(anna, ANNA, 'sound');
    expect((await ask(anna, 'plugin-delegation-request', { action: 'revoke', pluginId: 'sound', generationId: sound })).ok).toBe(true);
    await staleWrite(anna, 'sound', sound);
    // Ablauf: der Sweep meldet es allen von selbst
    await lock(anna, ANNA, 'song');
    const short = runtime.delegations.start('song', ANNA, 1_000);
    cleo.events.length = 0;
    await until('Ablauf gemeldet', () => cleo.events.some((e) => e.name === 'plugin-delegations' && e.data.records.length === 0), 4_000);
    expect(mode('song')).not.toBe('AUTO_AI');
    await staleWrite(anna, 'song', short.generationId);
    // Verlassen
    const spatial = await delegate(ben, BEN, 'spatial');
    ben.socket.emit('leave-session');
    await until('Delegation weg', () => runtime.delegations.get('spatial') === null);
    const back = await join(BEN);
    await staleWrite(back, 'spatial', spatial);
    // Nach Neubeitritt und eigener Übernahme zählt nur die neue Generation
    expect(await delegate(back, BEN, 'spatial')).not.toBe(spatial);
  }, 30_000);

  it('gibt Ausgabegeräten nur, was sie zum Verbinden brauchen', async () => {
    const { dj, anna, ben } = await four();
    await lock(anna, ANNA, 'eq');
    anna.socket.emit('plugin-settings', { pluginId: 'eq', settings: { geheim: 'EINSTELLUNG' } });
    anna.socket.emit('store-set', { key: 'projekt', value: JSON.stringify('SPEICHER') });
    await drained(anna);
    const outputs = [await join(CLEO, 'master-out'), await join('beamer000005', 'visual-out')];
    // Betrieb: jede Art von Session-Verkehr einmal auslösen.
    anna.socket.emit('plugin-settings', { pluginId: 'eq', settings: { geheim: 'EINSTELLUNG-2' } });
    anna.socket.emit('plugin-undo', { pluginId: 'eq' });
    anna.socket.emit('plugin-state', { pluginId: 'eq', state: 'PRO' });
    anna.socket.emit('store-set', { key: 'projekt', value: JSON.stringify('SPEICHER-2') });
    anna.socket.emit('store-remove', { key: 'projekt' });
    anna.socket.emit('session-nav', { pluginId: 'eq' });
    dj.socket.emit('main-out-update', { param: 'masterVolumeDb', value: -6 });
    await lock(ben, BEN, 'dsp');
    await ask(ben, 'plugin-delegation-request', { action: 'start', pluginId: 'dsp' });
    await ask(dj, 'plugin-takeover-request', { pluginId: 'eq' });
    anna.socket.emit('plugin-unlock', { pluginId: 'eq' });
    dj.socket.emit('plugin-lock-transfer', { pluginId: 'mixer', toUserId: BEN });
    await until('Übergabe', () => owner('mixer') === BEN);
    for (const out of outputs) {
      out.socket.emit('resync-session');
      out.socket.emit('plugin-lock', { pluginId: 'sound' });
      out.socket.emit('plugin-lock-transfer', { pluginId: 'mixer', toUserId: BEN });
      expect((await ask(out, 'plugin-takeover-request', { pluginId: 'sound' })).ok).toBe(false);
      expect((await ask(out, 'plugin-delegation-request', { action: 'start', pluginId: 'sound' })).ok).toBe(false);
    }
    await drained(dj, anna, ben, ...outputs);
    expect(owner('sound')).toBeNull();
    for (const out of outputs) {
      expect([...new Set(out.events.map((e) => e.name))].filter((name) => !OUTPUT_EVENTS.has(name))).toEqual([]);
      const text = JSON.stringify(out.events);
      expect(text).not.toMatch(/EINSTELLUNG|SPEICHER|generationId/);
      // Den Mixer-Halter und dessen Socket kennt das Gerät weiterhin – sonst kein Bild/Ton.
      expect(out.events.filter((e) => e.name === 'main-out-owner').at(-1)?.data.userId).toBe(BEN);
      const members = out.events.filter((e) => e.name === 'session-members').at(-1)!.data;
      expect(members.members.find((m: any) => m.userId === BEN)?.socketId).toBe(ben.socket.id);
      expect(Object.keys(members).sort()).toEqual(['mainOutUserId', 'members', 'roomId', 'selfMode']);
    }
    // Die Nutzer selbst bekommen weiterhin alles.
    expect(ben.events.some((e) => e.name === 'store-update')).toBe(true);
    expect(ben.events.some((e) => e.name === 'plugin-settings')).toBe(true);
    expect(ben.events.filter((e) => e.name === 'session-endpoints').at(-1)?.data.endpoints).toHaveLength(6);
  }, 20_000);

  it('verrät ohne Beitritt nichts – auch nicht dem fünften Nutzer', async () => {
    const { dj, ben } = await four();
    await lock(ben, BEN, 'dsp');
    const taken = await ask(dj, 'plugin-takeover-request', { pluginId: 'dsp' });
    await ask(ben, 'plugin-takeover-accept', { requestId: taken.requestId });
    const fifth = await connect('fremd0000006');
    fifth.socket.emit('join-session', { userId: DJ });
    await until('voll', () => fifth.events.some((e) => e.name === 'session-full'));
    fifth.socket.emit('resync-session');
    fifth.socket.emit('store-set', { key: 'x', value: '1' });
    fifth.socket.emit('plugin-lock', { pluginId: 'sound' });
    const history = await fifth.socket.timeout(4_000).emitWithAck('plugin-takeover-history');
    await drained(fifth);
    expect(history.entries).toEqual([]);
    expect((await dj.socket.timeout(4_000).emitWithAck('plugin-takeover-history')).entries).toHaveLength(1);
    expect(fifth.events.map((e) => e.name)).toEqual(['session-full']);
    expect(owner('sound')).toBeNull();
    expect(runtime.session.storeAll().x).toBeUndefined();
  }, 20_000);

  it('gibt eine abgelaufene Sperre an alle frei', async () => {
    await shutdown();
    await boot(1_000);
    const { anna, cleo } = await four();
    await lock(anna, ANNA, 'eq');
    await until('Ablauf', () => cleo.events.some((e) => e.name === 'plugin-unlock' && e.data.pluginId === 'eq' && e.data.reason === 'expired'), 5_000);
    expect(owner('eq')).toBeNull();
    await lock(cleo, CLEO, 'eq');
    anna.events.length = 0;
    anna.socket.emit('plugin-settings', { pluginId: 'eq', settings: { zuSpaet: true } });
    await drained(anna);
    expect(anna.events.some((e) => e.name === 'plugin-settings-rejected')).toBe(true);
  }, 20_000);
});
