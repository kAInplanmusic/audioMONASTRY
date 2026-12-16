import { describe, it, expect, vi } from 'vitest';
import {
  REDO_EMPTY_NOTICE, UNDO_AMBIGUOUS_NOTICE, UNDO_NO_TARGET_NOTICE, isTextInputTarget, rackPluginIdOf,
  resolveShortcut, resolveUndoTarget, runPluginUndo, type PluginUndoDeps,
} from '../src/core/input/shortcuts';

const IDS = ['mixer', 'eq', 'effect', 'dsp'];
const deps = (held: string[], lastUsed: string | null, steps = true) => {
  const d = {
    lastUsed: () => lastUsed, plugins: IDS, isController: (id: string) => held.includes(id),
    hasStep: () => steps, flush: vi.fn<(id: string) => void>(),
    send: vi.fn<(id: string, k: 'undo' | 'redo') => void>(), notify: vi.fn<(m: string) => void>(),
  };
  return d satisfies PluginUndoDeps;
};

describe('K3 globales Undo/Redo', () => {
  it('wirkt auf das zuletzt bediente, gehaltene Plugin', () => {
    const d = deps(['eq', 'effect'], 'effect');
    expect(runPluginUndo('undo', d)).toBe('done');
    expect(d.send).toHaveBeenCalledExactlyOnceWith('effect', 'undo');
    expect(d.flush).toHaveBeenCalledExactlyOnceWith('effect');
    expect(d.notify).not.toHaveBeenCalled();
  });

  it('zuletzt bedient, aber nicht gehalten → einziges gehaltenes Plugin', () => {
    expect(resolveUndoTarget('dsp', IDS, (id) => id === 'eq')).toEqual({ pluginId: 'eq' });
  });

  it('zuletzt bedient, nicht gehalten, nichts gehalten → Hinweis, kein Senden', () => {
    const d = deps([], 'eq');
    runPluginUndo('redo', d);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.flush).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith(UNDO_NO_TARGET_NOTICE);
  });

  it('mehrere gehalten, keines zuletzt bedient → Hinweis', () => {
    const d = deps(['eq', 'dsp'], null);
    runPluginUndo('undo', d);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith(UNDO_AMBIGUOUS_NOTICE);
  });

  it('leerer Verlauf → Hinweis, kein Senden/Flush', () => {
    const d = deps(['eq'], 'eq', false);
    runPluginUndo('redo', d);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.flush).not.toHaveBeenCalled();
    expect(d.notify).toHaveBeenCalledWith(REDO_EMPTY_NOTICE);
  });

  it('Texteingabe/contenteditable bleibt beim Browser (Filter vor der Auflösung)', () => {
    expect(isTextInputTarget({ tagName: 'INPUT', type: 'search' })).toBe(true);
    expect(isTextInputTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    const k = { code: 'KeyZ', key: 'z', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    expect(resolveShortcut(k)).toEqual({ kind: 'undo' });
    expect(resolveShortcut({ ...k, code: 'KeyY', key: 'y' })).toEqual({ kind: 'redo' });
  });

  it('erkennt die Rack-Zeile eines Ziels', () => {
    expect(rackPluginIdOf({ closest: () => ({ id: 'rack-eq' }) })).toBe('eq');
    expect(rackPluginIdOf({ closest: () => null })).toBeNull();
    expect(rackPluginIdOf(null)).toBeNull();
  });
});
