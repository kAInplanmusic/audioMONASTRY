import { describe, expect, it } from 'vitest';
import { PluginUndoHistory, PLUGIN_UNDO_GESTURE_IDLE_MS } from '../server/pluginUndoHistory';

describe('H4 – Zieh-Geste im Server-Verlauf', () => {
  it('fasst eine Geste unabhängig von Pausen zu genau einem Schritt zusammen', () => {
    const h = new PluginUndoHistory();
    h.record('eq', null, { v: 1 }, 'a', 0);
    h.beginGesture('eq', 'a', 100); // innerhalb 600 ms: trotzdem eigener Schritt
    h.record('eq', { v: 1 }, { v: 2 }, 'a', 200);
    h.record('eq', { v: 2 }, { v: 3 }, 'a', 5_000);
    h.endGesture('eq', 'a');
    h.record('eq', { v: 3 }, { v: 4 }, 'a', 5_100); // nach dem Ende: neuer Schritt
    expect(h.summary('eq').undoCount).toBe(3);
    h.commitUndo('eq');
    const step = h.peekUndo('eq');
    expect(step?.before).toEqual({ v: 1 });
    expect(step?.after).toEqual({ v: 3 });
  });

  it('Geste eines anderen Nutzers oder eine verfallene Geste fasst nicht zusammen', () => {
    const h = new PluginUndoHistory();
    h.beginGesture('eq', 'b', 0);
    h.record('eq', null, { v: 1 }, 'a', 10);
    h.record('eq', { v: 1 }, { v: 2 }, 'a', 2_000);
    expect(h.summary('eq').undoCount).toBe(2);
    h.beginGesture('fx', 'a', 0);
    h.record('fx', null, { v: 1 }, 'a', PLUGIN_UNDO_GESTURE_IDLE_MS + 1);
    h.record('fx', { v: 1 }, { v: 2 }, 'a', PLUGIN_UNDO_GESTURE_IDLE_MS + 2_000);
    expect(h.summary('fx').undoCount).toBe(2);
  });

  it('KI-Delegationsschritte werden nicht in eine menschliche Geste gezogen', () => {
    const h = new PluginUndoHistory();
    h.beginGesture('eq', 'a', 0);
    h.record('eq', null, { v: 1 }, 'a', 10);
    h.record('eq', { v: 1 }, { v: 2 }, 'a', 20, 'ai-delegation');
    expect(h.summary('eq').undoCount).toBe(2);
    expect(h.summary('eq').undoLabel).toMatch(/^KI: /);
  });
});
