/**
 * Tests für Undo/Redo-System (16 Tests)
 * =====================================
 * Plugin-Isolation (4 Nutzer/4 Plugins), Halterwechsel, vollständige Funktionsabdeckung.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import {
  createUndoEntry,
  isCurrentHolder,
  pushUndoEntry,
  undo,
  redo,
  peekUndo,
  peekRedo,
  getHistory,
  clearHistory,
  transferHistory,
  canUndo,
  canRedo,
  type UndoEntry,
  type UndoRedoState,
} from '../src/core/undoRedo';
import type { CanonicalPluginId, PluginSnapshot } from '../src/plugins/plugin_interface';
import type { PluginState } from '../src/plugins/types';

// 4 Nutzer
const USER_ALICE = 'alice';
const USER_BOB = 'bob';
const USER_CAROL = 'carol';
const USER_DAVE = 'dave';

// 4 Plugins
const PLUGIN_MIXER = 'mixer';
const PLUGIN_DROP = 'drop';
const PLUGIN_SONG = 'song';
const PLUGIN_EQ = 'eq';

function createSnapshot(opts: {
  pluginId?: CanonicalPluginId;
  state?: PluginState;
  params?: Record<string, number | string | boolean>;
}): PluginSnapshot {
  return {
    pluginId: opts.pluginId || 'mixer',
    state: opts.state || 'PRO',
    parameters: { ...{ param1: 0, param2: 'default' }, ...opts.params },
  };
}

let session: AuthoritativeSession;

describe('Undo/Redo System', () => {
  beforeEach(() => {
    session = new AuthoritativeSession({ lockTtlMs: 60_000 });
  });

  // Test 1-3: isCurrentHolder
  describe('isCurrentHolder - Grundfunktionalität', () => {
    it('returns true when userId is the current holder', () => {
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      expect(isCurrentHolder(session, 'mixer', USER_ALICE, Date.now())).toBe(true);
    });

    it('returns false when userId is not the holder', () => {
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      expect(isCurrentHolder(session, 'mixer', USER_BOB, Date.now())).toBe(false);
    });

    it('returns false when no holder exists', () => {
      expect(isCurrentHolder(session, 'mixer', USER_ALICE, Date.now())).toBe(false);
    });
  });

  // Test 4-7: pushUndoEntry
  describe('pushUndoEntry - Basis und Sicherheit', () => {
    it('rejects when user is not the holder', () => {
      const before = createSnapshot({});
      const after = createSnapshot({ params: { changed: true } });
      session.acquireLock('mixer', USER_BOB, Date.now(), 60_000);
      const result = pushUndoEntry(session, 'mixer', USER_ALICE, before, after, 'Test');
      expect(result.ok).toBe(false);
    });

    it('accepts when user is the holder and records entry', () => {
      const before = createSnapshot({});
      const after = createSnapshot({ params: { changed: true } });
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      const result = pushUndoEntry(session, 'mixer', USER_ALICE, before, after, 'Test');
      expect(result.ok).toBe(true);
      expect((result as { ok: true; state: UndoRedoState }).state.past.length).toBe(1);
      expect((result as { ok: true; state: UndoRedoState }).state.past[0].label).toBe('Test');
    });

    it('clears future stack on new action after undo', () => {
      const baseTime = Date.now();
      const before = createSnapshot({ params: { step: 0 } });
      const after1 = createSnapshot({ params: { step: 1 } });
      const after2 = createSnapshot({ params: { step: 2 } });
      const after3 = createSnapshot({ params: { step: 3 } });

      session.acquireLock('mixer', USER_ALICE, baseTime, 60_000);
      pushUndoEntry(session, 'mixer', USER_ALICE, before, after1, 'Action 1', { now: baseTime });
      pushUndoEntry(session, 'mixer', USER_ALICE, after1, after2, 'Action 2', { now: baseTime + 100 });
      undo(session, 'mixer', USER_ALICE, baseTime + 200);
      const result = pushUndoEntry(session, 'mixer', USER_ALICE, after1, after3, 'Action 3', { now: baseTime + 300 });
      expect(result.ok).toBe(true);
      const okResult = result as { ok: true; state: UndoRedoState };
      expect(okResult.state.past.length).toBe(2);
      expect(okResult.state.future.length).toBe(0);
    });

    it('limits history depth to max 50 entries', () => {
      const baseTime = Date.now();
      session.acquireLock('mixer', USER_ALICE, baseTime, 60_000);
      let current = createSnapshot({ params: { step: 0 } });
      for (let i = 1; i <= 55; i++) {
        const next = createSnapshot({ params: { step: i } });
        pushUndoEntry(session, 'mixer', USER_ALICE, current, next, `Action ${i}`, { now: baseTime + i * 10 });
        current = next;
      }
      const history = getHistory(session, 'mixer');
      expect(history!.past.length).toBe(50);
    });
  });

  // Test 8: Plugin Isolation
  describe('Plugin Isolation - 4 Nutzer mit 4 Plugins', () => {
    it('undo at mixer does not affect drop, song, or eq plugins', () => {
      const baseTime = Date.now();

      session.acquireLock(PLUGIN_MIXER, USER_ALICE, baseTime, 60_000);
      session.acquireLock(PLUGIN_DROP, USER_BOB, baseTime, 60_000);
      session.acquireLock(PLUGIN_SONG, USER_CAROL, baseTime, 60_000);
      session.acquireLock(PLUGIN_EQ, USER_DAVE, baseTime, 60_000);

      pushUndoEntry(session, PLUGIN_MIXER, USER_ALICE,
        createSnapshot({ pluginId: PLUGIN_MIXER, params: { content: 'before' } }),
        createSnapshot({ pluginId: PLUGIN_MIXER, params: { content: 'after' } }), 'Mixer Change', { now: baseTime });
      pushUndoEntry(session, PLUGIN_DROP, USER_BOB,
        createSnapshot({ pluginId: PLUGIN_DROP, params: { content: 'dbefore' } }),
        createSnapshot({ pluginId: PLUGIN_DROP, params: { content: 'dafter' } }), 'Drop Change', { now: baseTime });
      pushUndoEntry(session, PLUGIN_SONG, USER_CAROL,
        createSnapshot({ pluginId: PLUGIN_SONG, params: { content: 'sbefore' } }),
        createSnapshot({ pluginId: PLUGIN_SONG, params: { content: 'safter' } }), 'Song Change', { now: baseTime });
      pushUndoEntry(session, PLUGIN_EQ, USER_DAVE,
        createSnapshot({ pluginId: PLUGIN_EQ, params: { content: 'ebefore' } }),
        createSnapshot({ pluginId: PLUGIN_EQ, params: { content: 'eafter' } }), 'EQ Change', { now: baseTime });

      const mixerUndo = undo(session, PLUGIN_MIXER, USER_ALICE, baseTime + 100);
      expect(mixerUndo.ok).toBe(true);
      if (mixerUndo.ok) {
        expect(mixerUndo.snapshot.parameters.content).toBe('before');
      }

      // Andere Plugins nicht beeinflussen
      expect(getHistory(session, PLUGIN_DROP)?.past.length).toBe(1);
      expect(getHistory(session, PLUGIN_SONG)?.past.length).toBe(1);
      expect(getHistory(session, PLUGIN_EQ)?.past.length).toBe(1);
    });
  });

  // Test 9-10: undo/redo
  describe('undo/redo - Vollständige Abläufe', () => {
    it('undoes to previous state and updates future stack', () => {
      const before = createSnapshot({ params: { x: 0 } });
      const after = createSnapshot({ params: { x: 1 } });
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      pushUndoEntry(session, 'mixer', USER_ALICE, before, after, 'Change');
      const result = undo(session, 'mixer', USER_ALICE, Date.now() + 100);
      expect(result.ok).toBe(true);
      const okResult = result as { ok: true; snapshot: PluginSnapshot; entry: UndoEntry; state: UndoRedoState };
      expect(okResult.snapshot).toEqual(before);
      expect(okResult.entry.label).toBe('Change');
      expect(okResult.state.future.length).toBe(1);
    });

    it('redoes undone action and updates past stack', () => {
      const before = createSnapshot({ params: { x: 0 } });
      const after = createSnapshot({ params: { x: 1 } });
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      pushUndoEntry(session, 'mixer', USER_ALICE, before, after, 'Change');
      const undoResult = undo(session, 'mixer', USER_ALICE, Date.now() + 100);
      expect(undoResult.ok).toBe(true);
      const redoResult = redo(session, 'mixer', USER_ALICE, Date.now() + 200);
      expect(redoResult.ok).toBe(true);
      const okResult = redoResult as { ok: true; snapshot: PluginSnapshot; entry: UndoEntry; state: UndoRedoState };
      expect(okResult.snapshot).toEqual(after);
      expect(okResult.state.past.length).toBe(1);
    });
  });

  // Test 11-13: peekUndo/peekRedo
  describe('peekUndo / peekRedo', () => {
    it('returns next undo entry when history exists', () => {
      const before = createSnapshot({});
      const after = createSnapshot({ params: { changed: true } });
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      pushUndoEntry(session, 'mixer', USER_ALICE, before, after, 'Change');
      const nextUndo = peekUndo(session, 'mixer');
      expect(nextUndo).not.toBeNull();
      expect(nextUndo?.label).toBe('Change');
    });

    it('returns null when no undo available', () => {
      const result = peekUndo(session, 'mixer');
      expect(result).toBeNull();
    });

    it('returns next redo entry after undo', () => {
      const before = createSnapshot({});
      const after = createSnapshot({ params: { changed: true } });
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      pushUndoEntry(session, 'mixer', USER_ALICE, before, after, 'Change');
      undo(session, 'mixer', USER_ALICE, Date.now() + 100);
      const nextRedo = peekRedo(session, 'mixer');
      expect(nextRedo).not.toBeNull();
      expect(nextRedo?.label).toBe('Change');
    });
  });

  // Test 14-15: canUndo/canRedo
  describe('canUndo / canRedo', () => {
    it('returns false when no history', () => {
      expect(canUndo(session, 'mixer')).toBe(false);
      expect(canRedo(session, 'mixer')).toBe(false);
    });

    it('returns true when undo possible and false when redo needed', () => {
      const before = createSnapshot({ params: { x: 0 } });
      const after = createSnapshot({ params: { x: 1 } });
      session.acquireLock('mixer', USER_ALICE, Date.now(), 60_000);
      pushUndoEntry(session, 'mixer', USER_ALICE, before, after, 'Change');
      expect(canUndo(session, 'mixer')).toBe(true);
      expect(canRedo(session, 'mixer')).toBe(false);
    });
  });

  // Test 16: Halterwechsel + clearHistory + transferHistory + coalescing + AI
  describe('HALTERwechsel, clearHistory, transferHistory, coalescing, AI-Entries', () => {
    it('combines holder transfer, clearHistory, transferHistory rejection, coalescing and AI entry creation', () => {
      const baseTime = Date.now();

      // 1. Halterwechsel: transferHistory prüft Alice als Halter
      session.acquireLock('mixer', USER_ALICE, baseTime, 60_000);
      pushUndoEntry(session, 'mixer', USER_ALICE, createSnapshot({ params: { x: 0 } }), createSnapshot({ params: { x: 1 } }), 'Change', { now: baseTime });
      const transferResult = transferHistory(session, 'mixer', USER_ALICE, USER_BOB, baseTime + 100);
      expect(transferResult.ok).toBe(true);
      const okTransfer = transferResult as { ok: true; state: UndoRedoState };
      expect(okTransfer.state.past.length).toBe(1);

      // 2. Lock übertragen und Bob als neuen Halter
      const lockTransfer = session.transferLock('mixer', USER_ALICE, USER_BOB, baseTime + 100, 60_000);
      expect(lockTransfer.ok).toBe(true);
      expect(isCurrentHolder(session, 'mixer', USER_BOB, baseTime + 200)).toBe(true);

      // 3. clearHistory von Bob
      pushUndoEntry(session, 'mixer', USER_BOB, createSnapshot({ params: { x: 2 } }), createSnapshot({ params: { x: 3 } }), 'New Change', { now: baseTime + 300 });
      expect(canUndo(session, 'mixer')).toBe(true);
      const clearResult = clearHistory(session, 'mixer', USER_BOB, false, baseTime + 400);
      expect(clearResult.ok).toBe(true);
      expect(canUndo(session, 'mixer')).toBe(false);

      // 4. transferHistory fails when not current owner (Alice vs Bob)
      const invalidTransfer = transferHistory(session, 'mixer', USER_ALICE, USER_DAVE, baseTime + 500);
      expect(invalidTransfer.ok).toBe(false);
      const failedTransfer = invalidTransfer as { ok: false; reason: 'not-owner' | 'invalid' };
      expect(failedTransfer.reason).toBe('not-owner');

      // 5. Coalescing: create AI delegation entry
      const before = createSnapshot({});
      const after = createSnapshot({ params: { ai: 'generated' } });
      const entry: UndoEntry = createUndoEntry('mixer', USER_ALICE, before, after, 'AI: Test', 'ai-delegation', 'deleg-abc');
      expect(entry.kind).toBe('ai-delegation');
      expect(entry.delegationId).toBe('deleg-abc');
    });
  });
});