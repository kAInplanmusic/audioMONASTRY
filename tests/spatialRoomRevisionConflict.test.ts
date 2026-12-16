import { describe, expect, it } from 'vitest';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import { PluginSettingsStore, type PluginSettings } from '../src/core/session/pluginSettingsSync';

// ---------------------------------------------------------------------------
// SP-P2-03: Vier-Nutzer-Revisions- und Konfliktlogik für den spatialMONK-Raum.
// Server vergibt die Revision (monoton); ein Stand auf veralteter Basis wird
// abgewiesen, sobald seit der Basis ein anderer Akteur geschrieben hat; der
// Client holt per Resync den Serverstand. Simulation: 4 Clients, 10 000
// zufällige konkurrierende Änderungen (fester Seed) inkl. Halterwechsel,
// verspäteter Pakete, KI-Delegation und Undo.
// ---------------------------------------------------------------------------

const T0 = 1_700_000_000_000;
const PLUGIN = 'spatial';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('AuthoritativeSession – Basisrevision', () => {
  it('weist veraltete Stände eines anderen Akteurs ab, eigene Folgesendungen nicht', () => {
    const s = new AuthoritativeSession();
    s.acquireLock(PLUGIN, 'u1', T0);
    const a = s.setPluginSettings(PLUGIN, 'u1', { room: { x: 1, revision: 0 } }, T0, undefined, { baseRevision: 0, actor: 'u1|' });
    expect(a.ok).toBe(true);
    const rev = a.ok ? a.entry.revision : -1;
    expect((s.getPluginSettings(PLUGIN)!.settings.room as { revision: number }).revision).toBe(rev);
    // Gleicher Akteur, Basis noch vor dem eigenen Ack: angenommen (linear).
    expect(s.setPluginSettings(PLUGIN, 'u1', { room: { x: 2 } }, T0, undefined, { baseRevision: 0, actor: 'u1|' }).ok).toBe(true);
    // KI-Generation desselben Nutzers ist ein anderer Akteur.
    expect(s.setPluginSettings(PLUGIN, 'u1', { room: { x: 3 } }, T0, () => true, { baseRevision: rev, actor: 'u1|g1' }))
      .toEqual({ ok: false, reason: 'stale' });
    s.releaseLock(PLUGIN, 'u1', T0 + 1);
    s.acquireLock(PLUGIN, 'u2', T0 + 2);
    expect(s.setPluginSettings(PLUGIN, 'u2', { room: { x: 4 } }, T0 + 3, undefined, { baseRevision: rev, actor: 'u2|' }))
      .toEqual({ ok: false, reason: 'stale' });
    const cur = s.getPluginSettings(PLUGIN)!.revision;
    expect(s.setPluginSettings(PLUGIN, 'u2', { room: { x: 4 } }, T0 + 3, undefined, { baseRevision: cur, actor: 'u2|' }).ok).toBe(true);
    // Nicht-Halter bleibt abgewiesen, unabhängig von der Basis.
    expect(s.setPluginSettings(PLUGIN, 'u1', { room: { x: 5 } }, T0 + 4, undefined, { baseRevision: 999, actor: 'u1|' }))
      .toEqual({ ok: false, reason: 'not-owner' });
  });
});

type ToServer =
  | { kind: 'settings'; settings: PluginSettings; base?: number; generation?: string | null }
  | { kind: 'acquire' } | { kind: 'release' } | { kind: 'delegate' } | { kind: 'undo' }
  | { kind: 'forged'; settings: PluginSettings };
type ToClient =
  | { kind: 'settings'; entry: { settings: PluginSettings; revision: number; updatedBy: string } }
  | { kind: 'rejected' } | { kind: 'lock'; owner: string | null; generation: string | null };

interface Client {
  id: string;
  store: PluginSettingsStore;
  timers: Map<number, () => void>;
  outbox: ToServer[];
  inbox: ToClient[];
  believedOwner: string | null;
  generation: string | null;
}

describe('spatialMONK – 4 Clients, 10 000 konkurrierende Änderungen', () => {
  it('konvergiert bitgleich auf den Serverstand, nur Halter/Delegation schreiben, Revision streng monoton', () => {
    const rnd = mulberry32(0x5b2_03);
    const session = new AuthoritativeSession({ lockTtlMs: 1e12 } as never);
    let now = T0;
    let delegation: { userId: string; generation: string } | null = null;
    let genCounter = 0;
    let lastRevision = 0;
    let lastRoomRevision = 0;
    let accepted = 0, rejectedStale = 0, rejectedOwner = 0;
    const history: PluginSettings[] = [];

    const clients: Client[] = ['u1', 'u2', 'u3', 'u4'].map((id) => {
      const c: Client = { id, timers: new Map(), outbox: [], inbox: [], believedOwner: null, generation: null } as unknown as Client;
      let handle = 0;
      c.store = new PluginSettingsStore({
        send: (_pid, settings, generation, _automated, base) => { c.outbox.push({ kind: 'settings', settings, generation, base }); },
        getGeneration: () => c.generation,
        isHolder: () => c.believedOwner === c.id || c.generation !== null,
        setTimer: (fn) => { handle += 1; c.timers.set(handle, fn); return handle; },
        clearTimer: (h) => { c.timers.delete(h as number); },
      });
      return c;
    });
    const broadcast = (msg: ToClient, except?: string) => { for (const c of clients) if (c.id !== except) c.inbox.push(msg); };
    const lockMsg = (): ToClient => ({ kind: 'lock', owner: session.lockOwner(PLUGIN, now), generation: delegation?.generation ?? null });

    const commit = (from: string, result: ReturnType<AuthoritativeSession['setPluginSettings']>, sender?: Client) => {
      if (!result.ok) {
        if (result.reason === 'stale') rejectedStale += 1; else rejectedOwner += 1;
        if (sender) {
          sender.inbox.push({ kind: 'rejected' });
          const cur = session.getPluginSettings(PLUGIN);
          if (cur) sender.inbox.push({ kind: 'settings', entry: JSON.parse(JSON.stringify(cur)) });
        }
        return;
      }
      accepted += 1;
      const e = result.entry;
      // Revision streng monoton; Raumrevision = Serverrevision.
      expect(e.revision).toBeGreaterThan(lastRevision);
      const roomRev = (e.settings.room as { revision: number }).revision;
      expect(roomRev).toBeGreaterThan(lastRoomRevision);
      expect(roomRev).toBe(e.revision);
      lastRevision = e.revision; lastRoomRevision = roomRev;
      expect(e.updatedBy).toBe(from);
      history.push(e.settings);
      broadcast({ kind: 'settings', entry: JSON.parse(JSON.stringify(e)) });
    };

    const serverHandle = (c: Client, msg: ToServer) => {
      now += 1;
      switch (msg.kind) {
        case 'settings': {
          const owner = session.lockOwner(PLUGIN, now);
          const gen = msg.generation ?? null;
          const delegated = gen !== null && delegation?.generation === gen && delegation.userId === c.id;
          // Wie server/realtime.ts: mitgeschickte, aber ungültige Generation → Abweisung vorab.
          if ((delegation || gen !== null) && !delegated) { commit(c.id, { ok: false, reason: 'not-owner' }, c); break; }
          const result = session.setPluginSettings(PLUGIN, c.id, msg.settings, now, () => delegated,
            { baseRevision: msg.base, actor: `${c.id}|${gen ?? ''}` });
          // Nur Halter oder gültige Delegation darf angenommen werden.
          if (result.ok) expect(owner === c.id || delegated).toBe(true);
          commit(c.id, result, c);
          break;
        }
        case 'forged': {
          const result = session.setPluginSettings(PLUGIN, c.id, msg.settings, now, () => false, { baseRevision: 1e9, actor: `${c.id}|` });
          if (session.lockOwner(PLUGIN, now) !== c.id) expect(result.ok).toBe(false);
          commit(c.id, result, c);
          break;
        }
        case 'acquire': {
          if (session.acquireLock(PLUGIN, c.id, now).ok) {
            if (delegation) delegation = null; // neuer menschlicher Halter widerruft KI
            broadcast(lockMsg());
          }
          break;
        }
        case 'release': {
          if (session.releaseLock(PLUGIN, c.id, now)) broadcast(lockMsg());
          break;
        }
        case 'delegate': {
          // R5: KI übernimmt, Lock wird in derselben Transaktion frei.
          if (session.lockOwner(PLUGIN, now) === c.id) {
            genCounter += 1;
            delegation = { userId: c.id, generation: `g${genCounter}` };
            session.releaseLock(PLUGIN, c.id, now);
            broadcast(lockMsg());
          }
          break;
        }
        case 'undo': {
          const owner = session.lockOwner(PLUGIN, now);
          if (owner !== c.id || history.length < 2) break;
          const prev = history[history.length - 2];
          commit(c.id, session.setPluginSettings(PLUGIN, c.id, prev, now, undefined, { actor: `undo|undo|${now}|${c.id}` }));
          break;
        }
      }
    };

    const clientReceive = (c: Client, msg: ToClient) => {
      if (msg.kind === 'lock') {
        c.believedOwner = msg.owner;
        c.generation = msg.generation !== null && delegation?.userId === c.id && delegation.generation === msg.generation ? msg.generation : null;
      } else if (msg.kind === 'settings') {
        c.store.accept(PLUGIN, msg.entry);
      }
    };

    const randomRoom = (c: Client): PluginSettings => {
      const cur = c.store.read<PluginSettings>(PLUGIN) ?? {};
      const room = (cur.room ?? { revision: 0, sources: {} }) as { revision: number; sources: Record<string, { x: number; y: number }> };
      const src = `s${Math.floor(rnd() * 6)}`;
      return { ...cur, room: { ...room, sources: { ...room.sources, [src]: { x: Math.round(rnd() * 800 - 400) / 100, y: Math.round(rnd() * 800 - 400) / 100 } } } };
    };

    // Startzustand: u1 hält, Raum angelegt.
    session.acquireLock(PLUGIN, 'u1', now);
    broadcast(lockMsg());

    let changes = 0;
    let steps = 0;
    while (changes < 10_000) {
      steps += 1;
      const c = clients[Math.floor(rnd() * 4)];
      const r = rnd();
      if (r < 0.45) {
        // Änderung (zieht eine Quelle); nur wer sich für Halter/KI hält, schreibt.
        if (c.believedOwner === c.id || c.generation !== null) { c.store.write(PLUGIN, randomRoom(c)); changes += 1; }
      } else if (r < 0.55) {
        const [h, fn] = [...c.timers.entries()][0] ?? [];
        if (fn) { c.timers.delete(h!); fn(); }
      } else if (r < 0.75) {
        // Netz: Client → Server (FIFO, verspätet durch zufällige Auswahl).
        const m = c.outbox.shift(); if (m) serverHandle(c, m);
      } else if (r < 0.92) {
        const m = c.inbox.shift(); if (m) clientReceive(c, m);
      } else if (r < 0.95) {
        // Halterwechsel mitten im Ziehen: Halter gibt frei, ein anderer übernimmt.
        if (c.believedOwner === c.id && rnd() < 0.5) c.outbox.push({ kind: 'release' });
        else c.outbox.push({ kind: 'acquire' });
      } else if (r < 0.965) {
        if (c.believedOwner === c.id) c.outbox.push({ kind: 'delegate' });
      } else if (r < 0.98) {
        c.outbox.push({ kind: 'undo' });
      } else {
        // Fremder, gefälschter Schreibversuch (umgeht die Client-Halterprüfung).
        c.outbox.push({ kind: 'forged', settings: randomRoom(c) });
      }
    }
    expect(steps).toBeGreaterThan(10_000);
    console.info(`SP-P2-03 Simulation: Schritte=${steps}`);

    // Ausklingen: alle Timer, alle Pakete, bis Ruhe.
    for (let guard = 0; guard < 1000; guard += 1) {
      let busy = false;
      for (const c of clients) {
        for (const [h, fn] of [...c.timers.entries()]) { c.timers.delete(h); fn(); busy = true; }
        while (c.outbox.length) { serverHandle(c, c.outbox.shift()!); busy = true; }
      }
      for (const c of clients) while (c.inbox.length) { clientReceive(c, c.inbox.shift()!); busy = true; }
      if (!busy) break;
    }

    const server = session.getPluginSettings(PLUGIN)!;
    const serverJson = JSON.stringify(server.settings);
    for (const c of clients) {
      expect(c.store.hasPending(PLUGIN)).toBe(false);
      expect(JSON.stringify(c.store.read(PLUGIN))).toBe(serverJson);
    }
    // Die Simulation hat tatsächlich Konflikte, Halterwechsel und Abweisungen erzeugt.
    console.info(`angenommen=${accepted} stale=${rejectedStale} nicht-Halter=${rejectedOwner} Delegationen=${genCounter}`);
    expect(accepted).toBeGreaterThan(1000);
    expect(rejectedStale).toBeGreaterThan(10);
    expect(rejectedOwner).toBeGreaterThan(10);
    expect(genCounter).toBeGreaterThan(5);
    expect(lastRevision).toBe(server.revision);
  });
});
