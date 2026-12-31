/** Bausteine der Großansichten: SYNC/▶/■, Umschalter, Berühr-Tasten und Klaviatur (docs/design/GROSSANSICHT_VORLAGE.md). */
import React, { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { isPluginSynced, pluginSyncVersion, setPluginSync, subscribePluginSync } from '../core/session/pluginSync';
import { setPluginTransport } from '../core/session/pluginTransport';
import { usePluginPlaying } from '../hooks/usePluginPlaying';

/** Klang beim Berühren, nicht erst beim Loslassen – auch mit zwei Fingern zugleich. Tastatur und Screenreader lösen nur `click` aus. */
export const onTouch = (play: () => void) => ({
  onPointerDown: (e: React.PointerEvent) => { if (e.button === 0) play(); },
  onClick: (e: React.MouseEvent) => { if (e.detail === 0) play(); },
});

export function BvToggle({ on, label, title, ariaLabel, disabled, onClick }: {
  on: boolean; label: string; title?: string; ariaLabel?: string; disabled?: boolean; onClick: () => void;
}) {
  return <button type="button" aria-pressed={on} disabled={disabled} title={title} aria-label={ariaLabel} onClick={onClick}>{label}</button>;
}

export function BvSync({ id, disabled }: { id: string; disabled: boolean }) {
  useSyncExternalStore(subscribePluginSync, pluginSyncVersion, pluginSyncVersion);
  const synced = isPluginSynced(id);
  return <BvToggle on={synced} label="SYNC" title="Taktgleich mit Main" disabled={disabled} onClick={() => setPluginSync(id, !synced)} />;
}

/** SYNC, ▶ und ■ eines Plugins, das auf Main spielt. */
export function BvTransport({ id, name, disabled }: { id: string; name: string; disabled: boolean }) {
  const playing = usePluginPlaying(id);
  return (
    <>
      <BvSync id={id} disabled={disabled} />
      <button type="button" className="bv-sym" aria-pressed={playing} disabled={disabled} aria-label={`${name} spielen`} onClick={() => setPluginTransport(id, true)}>▶</button>
      <button type="button" className="bv-sym bv-stop" aria-pressed={!playing} disabled={disabled} aria-label={`${name} stoppen`} onClick={() => setPluginTransport(id, false)}>■</button>
    </>
  );
}

const WHITE = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16];
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const bvNote = (note: number): string => `${NAMES[((note % 12) + 12) % 12]}${Math.floor(note / 12) - 1}`;

/** Zehn weiße Tasten ab C oder (`pads`) 16 Halbtöne als Pads; gehalten klingt die Note. `y` = Anschlagstelle, 0 oben bis 1 unten. */
export function BvKeys({ base, pads = false, disabled, onDown, onUp }: { base: number; pads?: boolean; disabled: boolean; onDown: (note: number, y: number) => void; onUp: (note: number) => void }) {
  const held = useRef(new Map<number | string, number>());
  const up = useRef(onUp);
  useLayoutEffect(() => { up.current = onUp; });
  const release = (key: number | string) => {
    const note = held.current.get(key);
    if (note === undefined) return;
    held.current.delete(key);
    up.current(note);
  };
  // Schließt die Ansicht bei gehaltener Taste, endet die Note.
  useEffect(() => { const notes = held.current; return () => notes.forEach((n) => up.current(n)); }, []);
  const key = (offset: number, black = false, at?: number) => {
    const note = base + offset;
    return (
      <button key={offset} type="button" className={black ? 'bv-black' : ''} style={{ ['--at' as string]: at, ['--pc' as string]: 'var(--c)' }}
        disabled={disabled} aria-label={`Note ${bvNote(note)}`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          const r = e.currentTarget.getBoundingClientRect();
          release(e.pointerId);
          held.current.set(e.pointerId, note);
          onDown(note, r.height > 0 ? Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) : 0.5);
        }}
        onPointerUp={(e) => release(e.pointerId)} onPointerCancel={(e) => release(e.pointerId)} onLostPointerCapture={(e) => release(e.pointerId)}
        onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { held.current.set(e.key, note); onDown(note, 0.5); } }}
        onKeyUp={(e) => release(e.key)} onBlur={() => { release('Enter'); release(' '); }}>
        {pads || offset % 12 === 0 ? bvNote(note) : ''}
      </button>
    );
  };
  if (pads) return <div className="bv-pads" role="group" aria-label="Pads" style={{ ['--n' as string]: 8 }}>{Array.from({ length: 16 }, (_, i) => key(i))}</div>;
  return (
    <div className="bv-keys" role="group" aria-label="Klaviatur">
      {WHITE.map((o) => key(o))}
      {WHITE.slice(0, -1).map((o, i) => (WHITE[i + 1] - o === 2 ? key(o + 1, true, i + 1) : null))}
    </div>
  );
}
