/**
 * Laufende Anzeigen (Pegel, Zeit, Messwerte), die sich selbst zeichnen
 * =====================================================================
 * Ein Pegelbild kommt bis zu 60-mal je Sekunde. Über React gezeichnet kostete das
 * mehr als die halbe Zeit des Browsers und nahm dem Ton auf schwachen Rechnern
 * Rechenzeit. Diese Bausteine setzen nur Balkenhöhe, Lampe oder Text, und auch
 * das nur, wenn sich etwas Sichtbares ändert.
 */
import React, { useLayoutEffect, useRef } from 'react';
import { onMainLevel } from '../../core/audio/mainLevel';

export type Listen = (listener: () => void) => () => void;
const noListen: Listen = () => () => {};

/** Zeichnet bei jeder Meldung und nach jedem Rendern; `null` = nichts zu hören, keine Meldungen. */
function useLiveDraw(listen: Listen | null, draw: () => void): void {
  const latest = useRef(draw);
  useLayoutEffect(() => { latest.current = draw; draw(); });
  useLayoutEffect(() => (listen ?? noListen)(() => latest.current()), [listen]);
}

const percent = (v: number): string => `${Math.round(Math.max(0, Math.min(1, v)) * 200) / 2}%`;
function put(el: HTMLElement | null, key: 'height' | 'bottom', v: string): void {
  if (el && el.style[key] !== v) el.style[key] = v;
}

/** Pegelsäule (0..1) mit Spitzenmarke; ohne `listen` folgt sie dem Main-Pegel. */
export function LiveMeter({ level, peak, listen = onMainLevel, width }: {
  level: () => number; peak?: () => number; listen?: Listen | null; width?: number;
}) {
  const bar = useRef<HTMLElement | null>(null), top = useRef<HTMLElement | null>(null);
  useLiveDraw(listen, () => { put(bar.current, 'height', percent(level())); if (peak) put(top.current, 'bottom', percent(peak())); });
  return (
    <div className="am-vm" data-live-value="meter" style={{ width }}>
      <i ref={bar} />
      {peak ? <b ref={top} /> : null}
    </div>
  );
}

/** Lampenreihe: `lit` von `count` leuchten. */
export function LiveLamps({ count, lit }: { count: number; lit: () => number }) {
  const row = useRef<HTMLDivElement | null>(null);
  useLiveDraw(onMainLevel, () => {
    const n = lit();
    [...row.current?.children ?? []].forEach((lamp, k) => { if (lamp.classList.contains('am-on') !== k < n) lamp.classList.toggle('am-on', k < n); });
  });
  return <div className="am-hm" ref={row}>{Array.from({ length: count }, (_, k) => <i key={k} />)}</div>;
}

/** Messwert als Text. */
export function LiveText({ text, listen, className }: { text: () => string; listen: Listen; className?: string }) {
  const el = useRef<HTMLElement | null>(null);
  useLiveDraw(listen, () => { const t = text(); if (el.current && el.current.textContent !== t) el.current.textContent = t; });
  return <dd ref={el} className={className} />;
}
