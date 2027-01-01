/** dropMONK groß: Drop-Pads bzw. Übergang zwischen zwei Titeln, dann „An DJ“. Alles schreibt in den Stand des DropTerminal. */
import React from 'react';
import type { DropMode, QuantizationLevel } from '../context/DropContext';
import { AmKnob } from './am/amUi';
import { BigViewFrame } from './BigView';
import { BvSync, BvToggle } from './BigViewParts';
import { UndoRedoControls } from './UndoRedoControls';

const QUANT: readonly (readonly [QuantizationLevel, string])[] = [['instant', 'Sofort'], ['1/4', '1/4 Takt'], ['1/2', '1/2 Takt'], ['1bar', '1 Takt'], ['2bar', '2 Takte'], ['4bar', '4 Takte']];
const SIDES = [['from', 'Von'], ['to', 'Nach']] as const;

interface DropBigViewProps {
  mode: DropMode; onMode: (m: DropMode) => void; status: string;
  cats: readonly (readonly [string, string])[]; cat: string; onCat: (c: string) => void;
  pads: readonly { key: string; label: string; color: string; on: boolean; hit: () => void }[];
  quant: QuantizationLevel; onQuant: (q: QuantizationLevel) => void; loop: boolean; onLoop: () => void;
  length: number; onLength: (v: number) => void;
  titles: readonly { channel: number; name: string }[];
  fade: { from: string; to: string; bars: number }; fadeBars: readonly number[]; onFade: (change: Partial<{ from: string; to: string; bars: number }>) => void;
  onHear: () => void; onHush: () => void; canHear: boolean;
  canSend: boolean; sending: boolean; onSend: () => void; disabled: boolean;
  cycle?: number; onCycle?: (n: number) => void;
  slots?: readonly { id: number; name: string; on: boolean }[];
  onSlot?: (id: number) => void; onSave?: () => void; onJump?: () => void; onDrop?: () => void;
  jumpLeft?: number; dropIn?: string;
  clips?: readonly { id: number; name: string }[];
  onClip?: (id: number) => void;
  recording?: boolean; onRecord?: () => void; onMotion?: () => void;
}

export function DropBigView(p: DropBigViewProps) {
  const { disabled } = p;
  const pad = p.mode === 'generator';
  const live = p.mode === 'live';
  return (
    <BigViewFrame id="drop" name="dropMONK" tools={<>
      <span className="bv-info" role="status" title={p.status}>{p.status}</span>
      {pad && (
        <select className="am-sel" aria-label="Kategorie" value={p.cat} disabled={disabled} onChange={(e) => p.onCat(e.target.value)}>
          {p.cats.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      )}
      <BvSync id="drop" disabled={disabled} />
      {pad && <button type="button" className="bv-sym" disabled={disabled || !p.canHear} aria-label="Pad vorhören" title="Nur auf deinem Gerät" onClick={p.onHear}>▶</button>}
      {pad && <button type="button" className="bv-sym" disabled={disabled} aria-label="Vorhören stoppen" onClick={p.onHush}>■</button>}
    </>}>
      <div className="bv-body bv-noflow">
        {live ? (
          <div className="bv-pads" role="group" aria-label="Snapshots">
            {(p.slots ?? []).map((s) => (
              <button key={s.id} type="button" aria-pressed={s.on} disabled={disabled} onClick={() => p.onSlot?.(s.id)}>{s.name}</button>
            ))}
            {(p.clips ?? []).slice(0, 8).map((c) => (
              <button key={c.id} type="button" disabled={disabled} onClick={() => p.onClip?.(c.id)}>{c.name}</button>
            ))}
            {p.dropIn ? <span className="bv-info" role="status">Drop in {p.dropIn}</span> : null}
            {p.jumpLeft ? <span className="bv-info" role="status">Jump {Math.round((1 - p.jumpLeft) * 100)}%</span> : null}
          </div>
        ) : pad ? (
          <div className="bv-pads" role="group" aria-label="Drop-Pads" style={{ ['--n' as string]: Math.max(4, Math.ceil(p.pads.length / 2)) }}>
            {p.pads.map((x) => (
              <button key={x.key} type="button" style={{ ['--pc' as string]: x.color }} aria-pressed={x.on} disabled={disabled} onClick={x.hit}>{x.label}</button>
            ))}
            {p.pads.length === 0 && <span className="bv-empty">Keine Pads in dieser Kategorie</span>}
          </div>
        ) : (
          <div className="bv-fade">
            {p.titles.length > 1 && SIDES.map(([side, label]) => (
              <div key={side} className="bv-pads" role="group" aria-label={`${label} Titel`} style={{ ['--n' as string]: p.titles.length }}>
                {p.titles.map((t) => (
                  <button key={t.channel} type="button" style={{ ['--pc' as string]: 'var(--c)' }} aria-pressed={p.fade[side] === String(t.channel)} disabled={disabled}
                    aria-label={`${label} ${t.channel + 1} ${t.name}`} onClick={() => p.onFade({ [side]: String(t.channel) })}>{label} {t.channel + 1} · {t.name}</button>
                ))}
              </div>
            ))}
            {p.titles.length < 2 && <span className="bv-empty">Dafür müssen zwei Titel auf dem Pult liegen</span>}
          </div>
        )}
        <div className="bv-row" role="group" aria-label="Modus">
          <BvToggle on={live} label="Live" disabled={disabled} onClick={() => p.onMode('live')} />
          <BvToggle on={pad} label="Pad" disabled={disabled} onClick={() => p.onMode('generator')} />
          <BvToggle on={!pad && !live} label="Übergang" disabled={disabled} onClick={() => p.onMode('dj_transition')} />
          <UndoRedoControls pluginId="drop" />
          <span className="bv-gap" />
          {live ? [1, 2, 4, 8, 16].map((n) => (
            <BvToggle key={n} on={p.cycle === n} label={String(n)} title={`${n} Takte`} ariaLabel={`${n} Takte`} disabled={disabled} onClick={() => p.onCycle?.(n)} />
          )) : pad ? (
            <select className="am-sel" aria-label="Quantisierung" title="Der Drop startet auf diesem Raster" value={p.quant} disabled={disabled} onChange={(e) => p.onQuant(e.target.value as QuantizationLevel)}>
              {QUANT.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          ) : p.fadeBars.map((n) => <BvToggle key={n} on={p.fade.bars === n} label={String(n)} title={`${n} Takte lang`} ariaLabel={`${n} Takte`} disabled={disabled} onClick={() => p.onFade({ bars: n })} />)}
        </div>
        <div className="bv-side" role="group" aria-label="Senden">
          {pad && <AmKnob size="l" value={p.length} min={0} max={1} def={1} unit="pct" label="Länge" title="Länge des Drops" disabled={disabled || !p.canHear} onChange={p.onLength} />}
          {pad && <BvToggle on={p.loop} label="Loop" title="Läuft als Schleife, bis der DJ ■ drückt" disabled={disabled} onClick={p.onLoop} />}
          {live ? (
            <>
              <button type="button" className="bv-sym" disabled={disabled} onClick={p.onSave}>Speichern</button>
              <button type="button" className={p.recording ? 'bv-sym am-on' : 'bv-sym'} disabled={disabled} onClick={p.onRecord}>Rec</button>
              <button type="button" className="bv-sym" disabled={disabled} onClick={p.onMotion}>Motion</button>
              <button type="button" className="bv-sym" disabled={disabled || !p.canSend} onClick={p.onJump}>Jump</button>
              <button type="button" className="bv-go" disabled={disabled || !p.canSend} onClick={p.onDrop}>Drop</button>
            </>
          ) : (
            <button type="button" className="bv-go" disabled={disabled || !p.canSend || p.sending} title="Spielt erst nach dem Ja des DJ" onClick={p.onSend}>{p.sending ? '…' : 'An DJ'}</button>
          )}
        </div>
      </div>
    </BigViewFrame>
  );
}
