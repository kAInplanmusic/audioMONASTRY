/**
 * Ziehen auf Pultkanäle und Decks – mit Maus und Finger derselbe Weg (HTML5-Drag gibt es am iPhone nicht).
 * Maus: ab 6 px Bewegung. Finger: kurz halten, dann ziehen – sonst scrollt die Liste wie gewohnt.
 * Ziele tragen `data-desk-drop="ch:<0..7>"` oder `data-desk-drop="deck:L|R"`.
 */
import type React from 'react';
import type { MusicTrack } from '../../data/musicLibrary';

export type DeskDragItem = { kind: 'title'; track: MusicTrack } | { kind: 'source'; id: string };
export type DeskDropTarget = { channel: number } | { deck: 'L' | 'R' };
export const DESK_DROP_EVENT = 'am:desk-drop';
const HOLD_MS = 220, MOVE_PX = 6;

export function parseDropTarget(value: string | null | undefined): DeskDropTarget | null {
  const m = /^(?:ch:([0-7])|deck:([LR]))$/.exec(value ?? '');
  if (!m) return null;
  return m[1] !== undefined ? { channel: Number(m[1]) } : { deck: m[2] as 'L' | 'R' };
}

function scrollBox(from: Element | null): Element {
  for (let el = from; el; el = el.parentElement) {
    const s = getComputedStyle(el);
    if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4) return el;
  }
  return document.scrollingElement ?? document.documentElement;
}

export function startDeskDrag(e: React.PointerEvent<HTMLElement>, item: DeskDragItem, label: string): void {
  if (e.button !== 0 || (e.target as HTMLElement).closest('button,select,input')) return;
  const touch = e.pointerType !== 'mouse', id = e.pointerId, x0 = e.clientX, y0 = e.clientY;
  let ghost: HTMLDivElement | null = null, over: Element | null = null, raf = 0, x = x0, y = y0, leftEdge = false;

  const mark = (el: Element | null) => {
    if (el === over) return;
    over?.classList.remove('am-dropover');
    over = el;
    over?.classList.add('am-dropover');
  };
  const place = () => {
    if (!ghost) return;
    ghost.style.transform = `translate(${x + 14}px,${y - 18}px)`;
    mark(document.elementFromPoint(x, y)?.closest('[data-desk-drop]') ?? null);
  };
  /** Am Rand mitscrollen: Liste und Pult passen am Handy nicht zusammen ins Bild. */
  const autoScroll = () => {
    const edge = 56, dy = y < edge ? y - edge : y > window.innerHeight - edge ? y - window.innerHeight + edge : 0;
    // Beginnt das Ziehen schon am Rand, darf die Seite nicht gleich weglaufen.
    if (!dy) leftEdge = true;
    if (dy && leftEdge) { const at = document.elementFromPoint(x, Math.max(1, Math.min(window.innerHeight - 1, y))); scrollBox(at?.closest('.dj-view') ?? at).scrollBy(0, dy / 4); place(); }
    raf = requestAnimationFrame(autoScroll);
  };
  const begin = () => {
    if (ghost) return;
    ghost = document.createElement('div');
    ghost.className = 'am-dragghost';
    ghost.textContent = label;
    document.body.append(ghost);
    document.body.classList.add('am-dragging');
    window.getSelection()?.removeAllRanges();
    navigator.vibrate?.(15);
    place();
    raf = requestAnimationFrame(autoScroll);
  };
  const timer = touch ? window.setTimeout(begin, HOLD_MS) : 0;
  const end = () => {
    window.clearTimeout(timer);
    cancelAnimationFrame(raf);
    mark(null);
    ghost?.remove();
    ghost = null;
    document.body.classList.remove('am-dragging');
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', end);
    document.removeEventListener('touchmove', hold);
    document.removeEventListener('contextmenu', stop);
    window.removeEventListener('keydown', esc);
  };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== id) return;
    x = ev.clientX; y = ev.clientY;
    if (!ghost) {
      if (Math.hypot(x - x0, y - y0) < MOVE_PX) return;
      if (touch) { end(); return; } // Finger wischt: die Liste scrollt
      begin();
    }
    place();
  };
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== id) return;
    const target = ghost ? parseDropTarget(over?.getAttribute('data-desk-drop')) : null;
    end();
    if (target) window.dispatchEvent(new CustomEvent(DESK_DROP_EVENT, { detail: { item, target } }));
  };
  const hold = (ev: TouchEvent) => { if (ghost && ev.cancelable) ev.preventDefault(); };
  const stop = (ev: Event) => { ev.preventDefault(); };
  const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape') end(); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', end);
  document.addEventListener('touchmove', hold, { passive: false });
  if (touch) document.addEventListener('contextmenu', stop);
  window.addEventListener('keydown', esc);
}
