import { useSyncExternalStore } from 'react';
import { setNativeViewport } from './useDeviceLayout';

/**
 * Großansicht (Betreiber 2026-12-30): genau ein eigenes Plugin füllt den
 * Bildschirm. Reiner Ansichts-Merker dieses Geräts – Stand, Rechte und Ton
 * bleiben beim Plugin, nichts geht an die Session. mixerMONK groß = DJ-Ansicht.
 */
export const BIG_VIEW_PLUGINS = ['mixer', 'drop', 'effect', 'syntisampler', 'drumsampler', 'instru', 'stem', 'spatial', 'record'] as const;
export type BigViewId = (typeof BIG_VIEW_PLUGINS)[number];

interface BigViewState { current: BigViewId | null; own: readonly BigViewId[] }

let state: BigViewState = { current: null, own: [] };
let opener: HTMLElement | null = null;
const listeners = new Set<() => void>();
const set = (next: BigViewState): void => { state = next; listeners.forEach((l) => l()); };

export const readBigView = (): BigViewState => state;
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const useBigView = (): BigViewState => useSyncExternalStore(subscribe, readBigView, readBigView);

export function openBigView(id: BigViewId): void {
  // Fremde Plugins bleiben zu; nur der DJ-Ansicht darf man zuschauen.
  if (id !== 'mixer' && !state.own.includes(id)) return;
  if (!state.current) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  setNativeViewport('big', true);
  set({ ...state, current: id });
}

export function closeBigView(): void {
  const id = state.current;
  if (!id) return;
  set({ ...state, current: null });
  setNativeViewport('big', false);
  const back = opener;
  opener = null;
  // Erst wenn das Studio wieder in seiner Breite steht: zurück zum Plugin.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (state.current) return;
    document.getElementById(`rack-${id}`)?.scrollIntoView?.({ block: 'start' });
    if (back?.isConnected) back.focus({ preventScroll: true });
  }));
}

/** App meldet, welche dieser Plugins man gerade selbst hält und offen hat. */
export function setOwnBigViews(own: readonly BigViewId[]): void {
  if (own.join() === state.own.join()) return;
  set({ ...state, own });
  if (state.current && state.current !== 'mixer' && !own.includes(state.current)) closeBigView();
}
