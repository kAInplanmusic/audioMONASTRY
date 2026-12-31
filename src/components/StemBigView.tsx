/** stemMONK groß: jeder Stem eine große Taste, darunter Datei wählen und trennen. Ablauf und Rechte liegen im StemExtractorTerminal. */
import React from 'react';
import { BigViewFrame } from './BigView';
import { BvToggle, BvTransport, onTouch } from './BigViewParts';
import { UndoRedoControls } from './UndoRedoControls';

interface StemBigViewProps {
  status: string;
  stems: readonly { key: string; label: string; color: string; ready: boolean; play: () => void }[];
  busy: boolean; hasFile: boolean; onPick: () => void;
  canSplit: boolean; onSplit: () => void; canPlayAll: boolean; onPlayAll: () => void;
  warp: boolean; onWarp: () => void; disabled: boolean;
}

export function StemBigView(p: StemBigViewProps) {
  const { disabled } = p;
  return (
    <BigViewFrame id="stem" name="stemMONK" tools={<>
      <span className="bv-info" role="status" title={p.status}>{p.status}</span>
      <BvTransport id="stem" name="stemMONK" disabled={disabled} />
    </>}>
      <div className="bv-body bv-noflow bv-wide">
        <div className="bv-pads bv-stems" role="group" aria-label="Stems" style={{ ['--n' as string]: p.stems.length }}>
          {p.stems.map((s) => (
            <button key={s.key} type="button" style={{ ['--pc' as string]: s.color }} disabled={disabled || !s.ready} aria-label={`${s.label} anspielen`} {...onTouch(s.play)}>{s.label}</button>
          ))}
        </div>
        <div className="bv-row" role="group" aria-label="Trennen">
          <button type="button" disabled={disabled || p.busy} title="Audio-Datei wählen (WAV, MP3, FLAC, OGG, AIFF)" onClick={p.onPick}>{p.hasFile ? 'Andere Datei' : 'Datei'}</button>
          <button type="button" className="bv-go" disabled={disabled || !p.canSplit} onClick={p.onSplit}>{p.busy ? 'Abbrechen' : 'Trennen'}</button>
          <button type="button" disabled={disabled || !p.canPlayAll} title="Alle Stems anspielen" onClick={p.onPlayAll}>Alle</button>
          <span className="bv-gap" />
          <UndoRedoControls pluginId="stem" />
          <BvToggle on={p.warp} label="Warp" title="An das Tempo des Projekts anpassen" disabled={disabled || p.busy} onClick={p.onWarp} />
        </div>
      </div>
    </BigViewFrame>
  );
}
