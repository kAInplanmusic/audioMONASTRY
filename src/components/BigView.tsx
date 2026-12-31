/** Großansicht: Rahmen, Leiste zum Wechseln und die Knöpfe zum Öffnen (docs/UI_SPEC.md, „Großansicht“). */
import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useDeviceLayout } from '../hooks/useDeviceLayout';
import { BIG_VIEW_PLUGINS, closeBigView, openBigView, useBigView, type BigViewId } from '../hooks/useBigView';
import { ConnectionBanner } from './ConnectionBanner';
import { amColor } from './am/amUi';

/** Reiter und Handy-Knopf: der Name ohne MONK, der Mixer heißt hier DJ. */
const tabName = (id: BigViewId): string => (id === 'mixer' ? 'DJ' : id);
const openName = (id: BigViewId): string => (id === 'mixer' ? 'DJ-Ansicht öffnen' : `${id}MONK groß öffnen`);
const isBig = (id: string): id is BigViewId => (BIG_VIEW_PLUGINS as readonly string[]).includes(id);

/** Seite dahinter festhalten und den Fokus in die Ansicht holen. */
export function useBigViewFrame(): React.RefObject<HTMLDivElement | null> {
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    root.current?.focus();
    return () => { document.body.style.overflow = overflow; };
  }, []);
  return root;
}

/** „‹ Studio“ und, wenn man mehrere hält, die eigenen Plugins zum Umschalten. */
export function BigViewTabs() {
  const { current, own } = useBigView();
  const tabs = BIG_VIEW_PLUGINS.filter((id) => own.includes(id) || id === current);
  return (
    <nav className="bv-tabs" aria-label="Großansicht">
      <button type="button" onClick={closeBigView}>‹ Studio</button>
      {tabs.length > 1 && tabs.map((id) => (
        <button key={id} type="button" className="bv-tab" style={{ ['--c' as string]: amColor(id) }} aria-pressed={id === current} onClick={() => openBigView(id)}>{tabName(id)}</button>
      ))}
    </nav>
  );
}

export function BigViewFrame({ id, name, tools, children }: { id: BigViewId; name: string; tools?: React.ReactNode; children: React.ReactNode }) {
  const root = useBigViewFrame();
  return createPortal(
    <div ref={root} className="am bv-view" style={{ ['--c' as string]: amColor(id) }} role="dialog" aria-modal="true" aria-label={`${name} groß`} tabIndex={-1}
      onKeyDown={(e) => { if (e.key === 'Escape') closeBigView(); }}>
      <ConnectionBanner />
      <div className="bv-top"><BigViewTabs />{tools}</div>
      {children}
    </div>, document.body);
}

/** Knopf in der Plugin-Zeile: nur auf Handy und Tablet, am PC ist genug Platz. */
export function BigViewOpenButton({ id, name }: { id: string; name: string }) {
  const { own } = useBigView();
  const touch = useDeviceLayout().device !== 'desktop';
  if (!touch || !isBig(id) || !own.includes(id)) return null;
  return <button type="button" className="am-btn bv-open" aria-label={`${name} groß öffnen`} title="Auf den ganzen Bildschirm" onClick={() => openBigView(id)}>⤢ Groß</button>;
}

/** Am Handy ist das Studio winzig: ein fingergroßer Knopf unten führt direkt in die Großansicht. */
export function BigViewPhoneButton() {
  const { current, own } = useBigView();
  if (useDeviceLayout().device !== 'phone' || current) return null;
  const id: BigViewId = own.includes('mixer') ? 'mixer' : own[0] ?? 'mixer';
  return createPortal(<button type="button" className="am am-djphone" onClick={() => openBigView(id)}>▶ {openName(id)}</button>, document.body);
}
