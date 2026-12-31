/** spatialMONK groß: der Raum mit ziehbaren Quellen und die vier Effekt-Tasten. Alles schreibt in den Stand des SpatialRack. */
import React, { useRef } from 'react';
import { AM_MODULE } from './am/amUi';
import { BigViewFrame } from './BigView';
import { BvToggle } from './BigViewParts';
import { UndoRedoControls } from './UndoRedoControls';

type Mode = 'ON_TOP' | 'SEPARATION';
export interface BigSource { id: string; name: string; x: number; y: number }

interface SpatialBigViewProps {
  channels: readonly { id: string; name: string }[]; active: string; onActive: (id: string) => void;
  /** Kann gerade gewechselt werden? Während Aufnahme und Effekt bleibt die Quelle fest. */
  fixed: boolean;
  status: string; mode: Mode; onMode: (m: Mode) => void;
  room: React.ReactNode; inRoom: boolean; onInRoom: () => void;
  effects: readonly { text: string; on: boolean; press: () => void }[]; effectsReady: boolean;
  recording: boolean; canRecord: boolean; onRecord: () => void;
  playing: boolean; canPlay: boolean; onPlay: () => void; loop: boolean; onLoop: () => void;
  disabled: boolean;
}

export function SpatialBigView(p: SpatialBigViewProps) {
  const { disabled } = p;
  return (
    <BigViewFrame id="spatial" name="spatialMONK" tools={<>
      <span className="bv-info" role="status">{p.status}</span>
      <select className="am-sel" aria-label="Quelle" value={p.active} disabled={disabled || p.fixed} onChange={(e) => p.onActive(e.target.value)}>
        {p.channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </>}>
      <div className="bv-body bv-noflow bv-low">
        {p.room}
        <div className="bv-row" role="group" aria-label="Ausgabe">
          <BvToggle on={p.mode === 'ON_TOP'} label="On top" title="Stereo bleibt hörbar, der Raum läuft zusätzlich" disabled={disabled} onClick={() => p.onMode('ON_TOP')} />
          <BvToggle on={p.mode === 'SEPARATION'} label="Separation" title="Nur der Raum ist hörbar" disabled={disabled} onClick={() => p.onMode('SEPARATION')} />
          <span className="bv-gap" />
          <UndoRedoControls pluginId="spatial" />
        </div>
        <div className="bv-takes" role="group" aria-label="Effekt-Tasten">
          {p.effects.map((e, i) => (
            <button key={i} type="button" aria-pressed={e.on} title={e.text} aria-label={`Effekt ${i + 1}: ${e.text}`} disabled={disabled || !p.effectsReady} onClick={e.press}>{e.text}</button>
          ))}
        </div>
        <div className="bv-side" role="group" aria-label="Quelle und Bahn">
          <BvToggle on={p.inRoom} label="Im Raum" disabled={disabled} onClick={p.onInRoom} />
          <BvToggle on={p.recording} label="Rec" title="Bahn der Quelle aufnehmen" disabled={disabled || !p.canRecord} onClick={p.onRecord} />
          <BvToggle on={p.playing} label="Play" title="Aufgenommene Bahn abspielen" disabled={disabled || !p.canPlay} onClick={p.onPlay} />
          <BvToggle on={p.loop} label="Loop" title="Bahn wiederholen" disabled={disabled} onClick={p.onLoop} />
        </div>
      </div>
    </BigViewFrame>
  );
}

/** Raum von oben: Punkt anfassen und ziehen, die Quelle ist damit gewählt. −1…1, vorne ist oben. */
export function SpatialBigRoom({ sources, active, fixed, disabled, onActive, onMove }: {
  sources: readonly BigSource[]; active: string; fixed: boolean; disabled: boolean; onActive: (id: string) => void; onMove: (id: string, x: number, y: number) => void;
}) {
  const area = useRef<HTMLDivElement | null>(null);
  const held = useRef(new Map<number, string>());
  const color = AM_MODULE['spatial']?.color ?? 'var(--c)';
  return (
    <div ref={area} className="bv-room" role="group" aria-label="Raum" style={{ ['--pc' as string]: color }}>
      <span className="bv-front" aria-hidden="true">Vorne</span>
      {sources.length === 0 && <span className="bv-empty">Noch keine Quelle im Raum</span>}
      {sources.map((s) => (
        <button key={s.id} type="button" aria-label={`${s.name} im Raum`} aria-pressed={s.id === active} disabled={disabled || (fixed && s.id !== active)}
          style={{ left: `${(s.x + 1) * 50}%`, top: `${(1 - s.y) * 50}%` }}
          onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture?.(e.pointerId); held.current.set(e.pointerId, s.id); onActive(s.id); }}
          onPointerMove={(e) => {
            const r = area.current?.getBoundingClientRect();
            if (held.current.get(e.pointerId) !== s.id || !r?.width || !r.height) return;
            const at = (v: number) => Math.max(-1, Math.min(1, v));
            onMove(s.id, at(((e.clientX - r.left) / r.width) * 2 - 1), at(1 - ((e.clientY - r.top) / r.height) * 2));
          }}
          onPointerUp={(e) => { held.current.delete(e.pointerId); }} onLostPointerCapture={(e) => { held.current.delete(e.pointerId); }}
          onClick={(e) => { if (e.detail === 0) onActive(s.id); }}
          onKeyDown={(e) => {
            const [dx, dy] = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] } as Record<string, [number, number]>)[e.key] ?? [0, 0];
            if (!dx && !dy) return;
            e.preventDefault();
            onActive(s.id);
            onMove(s.id, Math.max(-1, Math.min(1, s.x + dx * 0.05)), Math.max(-1, Math.min(1, s.y + dy * 0.05)));
          }}>{s.name}</button>
      ))}
    </div>
  );
}
