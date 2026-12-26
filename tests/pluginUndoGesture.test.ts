import { describe, expect, it } from 'vitest';
import { PluginUndoHistory, PLUGIN_UNDO_COALESCE_MS, PLUGIN_UNDO_GESTURE_IDLE_MS, PLUGIN_UNDO_MAX_DEPTH, PLUGIN_UNDO_PERSIST_CHARS } from '../server/pluginUndoHistory';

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

describe('6b – Versiegeln, Tiefe und Sicherung des Verlaufs', () => {
  it('zieht eine neue Geste nicht in eine frühere ohne Ende', () => {
    const h = new PluginUndoHistory();
    h.beginGesture('eq', 'a', 0);
    h.record('eq', null, { v: 1 }, 'a', 10); // Verbindungsabbruch: kein Ende
    h.beginGesture('eq', 'a', PLUGIN_UNDO_GESTURE_IDLE_MS + 5_000);
    h.record('eq', { v: 1 }, { v: 2 }, 'a', PLUGIN_UNDO_GESTURE_IDLE_MS + 5_010);
    expect(h.summary('eq').undoCount).toBe(2);
  });

  it('begrenzt die Tiefe', () => {
    const h = new PluginUndoHistory();
    for (let i = 0; i < PLUGIN_UNDO_MAX_DEPTH + 5; i += 1) h.record('eq', { v: i }, { v: i + 1 }, 'a', i * (PLUGIN_UNDO_COALESCE_MS + 1));
    expect(h.summary('eq').undoCount).toBe(PLUGIN_UNDO_MAX_DEPTH);
  });

  it('sichert die neuesten Schritte gekürzt und stellt sie versiegelt wieder her', () => {
    const h = new PluginUndoHistory();
    const state = (v: number) => ({ v, pad: 'x'.repeat(3_000) });
    for (let i = 0; i < 6; i += 1) h.record('eq', state(i), state(i + 1), 'a', i * 1_000);
    h.commitUndo('eq');
    const saved = JSON.parse(JSON.stringify(h.serialize()));
    expect(JSON.stringify(saved).length).toBeLessThan(PLUGIN_UNDO_PERSIST_CHARS + 200);

    const back = new PluginUndoHistory();
    back.restore(saved, () => state(5));
    expect(back.peekUndo('eq')?.before).toEqual(state(4));
    expect(back.peekRedo('eq')?.after).toEqual(state(6));
    const count = back.summary('eq').undoCount;
    back.record('eq', state(5), state(9), 'a', 5_001);
    expect(back.summary('eq').undoCount).toBe(count + 1);
  });

  it('verwirft einen Verlauf, der nicht zum Plugin-Stand passt, und kaputte Daten', () => {
    const h = new PluginUndoHistory();
    h.record('eq', { v: 1 }, { v: 2 }, 'a', 0);
    const back = new PluginUndoHistory();
    back.restore(h.serialize(), () => ({ v: 7 }));
    expect(back.all()).toEqual([]);
    for (const junk of [null, 'x', [null], [['eq', null]], [['eq', { past: [{ before: 1 }] }]]]) {
      expect(() => back.restore(junk, () => ({}))).not.toThrow();
    }
    expect(back.all()).toEqual([]);
  });

  it('spatialMONK: die vom Server hochgezählte Raumrevision verwirft den Verlauf nicht', () => {
    const h = new PluginUndoHistory();
    h.record('spatial', { room: { w: 1, revision: 1 } }, { room: { w: 2, revision: 2 } }, 'a', 0);
    const back = new PluginUndoHistory();
    back.restore(h.serialize(), () => ({ room: { w: 2, revision: 9 } }));
    expect(back.summary('spatial').undoCount).toBe(1);
  });
});
