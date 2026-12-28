import { describe, it, expect, vi } from 'vitest';
import {
  RESERVED_BROWSER_COMBOS, SHORTCUTS, isApplePlatform, isTextInputTarget, resolveShortcut, runShortcut, type KeyLike, type ShortcutDeps,
} from '../src/core/input/shortcuts';

const k = (code: string, key = '', m: Partial<KeyLike> = {}): KeyLike =>
  ({ code, key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...m });
const deps = (holder: boolean): ShortcutDeps => ({
  isMixerHolder: () => holder, isPlaying: () => false, play: vi.fn(), stop: vi.fn(),
  toggleMetronome: vi.fn(), deckAction: vi.fn(), setHelp: vi.fn(), undoRedo: vi.fn(() => 'done' as const),
});

describe('K3 Tastaturkürzel', () => {
  it('löst die Keymap auf', () => {
    expect(resolveShortcut(k('Space', ' '))).toEqual({ kind: 'transport' });
    expect(resolveShortcut(k('KeyM', 'm'))).toEqual({ kind: 'metronome' });
    expect(resolveShortcut(k('Digit3', '3'))).toEqual({ kind: 'hotCue', side: 'L', index: 2 });
    expect(resolveShortcut(k('Digit3', '§', { shiftKey: true }))).toEqual({ kind: 'hotCue', side: 'R', index: 2 });
    expect(resolveShortcut(k('KeyL', 'L', { shiftKey: true }))).toEqual({ kind: 'reloop', side: 'R' });
    expect(resolveShortcut(k('Slash', '?', { shiftKey: true }))).toEqual({ kind: 'help' });
    expect(resolveShortcut(k('KeyZ', 'z', { ctrlKey: true }))).toEqual({ kind: 'undo' });
    expect(resolveShortcut(k('KeyZ', 'z', { metaKey: true, shiftKey: true }), true)).toEqual({ kind: 'redo' });
    expect(resolveShortcut(k('KeyW', 'w', { ctrlKey: true }))).toBeNull();
    expect(resolveShortcut(k('KeyL', 'l', { ctrlKey: true }))).toBeNull();
    expect(resolveShortcut(k('Digit1', '1', { ctrlKey: true }))).toBeNull();
    expect(resolveShortcut(k('KeyQ', 'q'))).toBeNull();
  });

  it('folgt der Beschriftung: Strg+Z auf QWERTZ liegt auf KeyY und bleibt Rückgängig', () => {
    expect(resolveShortcut(k('KeyY', 'z', { ctrlKey: true }))).toEqual({ kind: 'undo' });
    expect(resolveShortcut(k('KeyY', 'Z', { ctrlKey: true, shiftKey: true }))).toEqual({ kind: 'redo' });
    expect(resolveShortcut(k('KeyZ', 'y', { ctrlKey: true }))).toEqual({ kind: 'redo' });
    expect(resolveShortcut(k('Semicolon', 'm'))).toEqual({ kind: 'metronome' }); // AZERTY
    // Kein lateinischer Buchstabe auf der Taste (kyrillisch): die Lage entscheidet.
    expect(resolveShortcut(k('KeyZ', 'я', { ctrlKey: true }))).toEqual({ kind: 'undo' });
  });

  it('erkennt Apple-Geräte (⌘ statt Strg), auch iPad', () => {
    for (const p of ['MacIntel', 'iPad', 'iPhone']) expect(isApplePlatform(p), p).toBe(true);
    for (const p of ['Win32', 'Linux x86_64', '']) expect(isApplePlatform(p), p).toBe(false);
  });

  it('ignoriert Texteingaben (aiMONK-Feld, contenteditable)', () => {
    expect(isTextInputTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextInputTarget({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextInputTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTextInputTarget({ tagName: 'INPUT', type: 'range' })).toBe(false);
    expect(isTextInputTarget({ tagName: 'DIV', closest: () => null })).toBe(false);
  });

  it('ohne mixerMONK-Halter keine Transport-/Deck-Aktion', () => {
    const d = deps(false);
    expect(runShortcut({ kind: 'transport' }, d)).toBe('denied');
    expect(runShortcut({ kind: 'hotCue', side: 'L', index: 0 }, d)).toBe('denied');
    expect(runShortcut({ kind: 'reloop', side: 'R' }, d)).toBe('denied');
    expect(d.play).not.toHaveBeenCalled();
    expect(d.deckAction).not.toHaveBeenCalled();
    const h = deps(true);
    expect(runShortcut({ kind: 'transport' }, h)).toBe('done');
    expect(h.play).toHaveBeenCalledOnce();
    runShortcut({ kind: 'loopIn', side: 'L' }, h);
    expect(h.deckAction).toHaveBeenCalledOnce();
    expect(runShortcut({ kind: 'undo' }, h)).toBe('done');
    expect(h.undoRedo).toHaveBeenCalledWith('undo');
  });

  it('belegt keine reservierten Browser-Kürzel', () => {
    const combos = SHORTCUTS.map((s) => s.combo);
    for (const c of combos) expect(RESERVED_BROWSER_COMBOS).not.toContain(c);
    for (const c of RESERVED_BROWSER_COMBOS) {
      const [code, ...mods] = c.split('+').reverse();
      const ev = k(code.replace(/^key/, 'Key').replace(/^digit/, 'Digit').replace(/^arrow/, 'Arrow')
        .replace(/^tab$/, 'Tab').replace(/^f(\d+)$/, 'F$1').replace(/^equal$/, 'Equal').replace(/^minus$/, 'Minus'), '',
        { ctrlKey: mods.includes('mod'), shiftKey: mods.includes('shift'), altKey: mods.includes('alt') });
      expect(resolveShortcut(ev), c).toBeNull();
    }
  });
});
