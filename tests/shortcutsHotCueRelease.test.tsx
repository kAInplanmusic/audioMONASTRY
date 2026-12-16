// @vitest-environment jsdom
/**
 * G3/K3: Hot-Cue-Kürzel senden Drücken und Loslassen über den Deck-Ereignisweg
 * (skin-unabhängig); verweigerte Kürzel zeigen einen kurzen Hinweis.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, renderHook, act, cleanup, screen } from '@testing-library/react';

const rtc = { isMainOutOwner: true };
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: { getIsPlaying: () => false, play: vi.fn(), stop: vi.fn() } }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: rtc }));
vi.mock('../src/hooks/useUndoRedo', () => ({ getUndoSummary: () => ({ undoCount: 0, redoCount: 0 }) }));
vi.mock('../src/utils/pluginSettings', () => ({ flushPluginSettings: vi.fn(), isPluginSettingsHolder: () => false }));
vi.mock('../src/plugins/adapters', () => ({ CANONICAL_PLUGIN_IDS: [] }));

const { useShortcuts, ShortcutNotice } = await import('../src/hooks/useShortcuts');
const { DECK_SHORTCUT_EVENT } = await import('../src/core/input/shortcuts');

afterEach(() => { cleanup(); rtc.isMainOutOwner = true; });

describe('Hot-Cue-Kürzel drücken/loslassen', () => {
  it('Umschalt+3 drücken, Umschalt zuerst lösen: Loslassen trifft trotzdem Deck R', () => {
    const seen: unknown[] = [];
    const on = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener(DECK_SHORTCUT_EVENT, on);
    renderHook(() => useShortcuts());
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit3', key: '§', shiftKey: true })); });
    act(() => { window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ShiftLeft', key: 'Shift' })); });
    act(() => { window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Digit3', key: '3' })); });
    window.removeEventListener(DECK_SHORTCUT_EVENT, on);
    expect(seen).toEqual([
      { kind: 'hotCue', side: 'R', index: 2, event: 'down' },
      { kind: 'hotCue', side: 'R', index: 2, event: 'up' },
    ]);
  });

  it('Nicht-Halter: kein Deck-Ereignis, sichtbarer Hinweis', () => {
    rtc.isMainOutOwner = false;
    const seen = vi.fn();
    window.addEventListener(DECK_SHORTCUT_EVENT, seen);
    const { result } = renderHook(() => useShortcuts());
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyI', key: 'i' })); });
    window.removeEventListener(DECK_SHORTCUT_EVENT, seen);
    expect(seen).not.toHaveBeenCalled();
    expect(result.current.notice).toMatch(/mixerMONK-Halter/);
    render(<ShortcutNotice notice={result.current.notice} />);
    expect(screen.getByRole('status').textContent).toMatch(/mixerMONK-Halter/);
  });
});
