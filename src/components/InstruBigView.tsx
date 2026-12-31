/** instruMONK groß: Klaviatur oder Pads über den ganzen Bildschirm. Instrument und Spielansicht kommen aus dem InstrumentsTerminal. */
import React, { useState } from 'react';
import { instrumentBackend } from '../core/instrument/InstrumentBackend';
import { BigViewFrame } from './BigView';
import { bvNote, BvKeys, BvToggle, BvTransport } from './BigViewParts';
import { UndoRedoControls } from './UndoRedoControls';

interface InstruBigViewProps {
  groups: readonly { name: string; items: readonly { id: number; name: string }[] }[];
  selected: number | ''; onSelect: (id: number) => void; status: string;
  pads: boolean; onPads: (pads: boolean) => void; disabled: boolean;
}

export function InstruBigView(p: InstruBigViewProps) {
  const { disabled } = p;
  const [octave, setOctave] = useState(3);
  const base = 12 * (octave + 1);
  // Oben laut, unten leise – wie die Tasten im Studio.
  const down = (note: number, y: number) => { instrumentBackend.noteOn(note, Math.max(0.2, 1 - y)); };
  const up = (note: number) => { instrumentBackend.noteOff(note); };
  return (
    <BigViewFrame id="instru" name="instruMONK" tools={<>
      <span className="bv-info" role="status">{p.status}</span>
      <select className="am-sel" aria-label="Instrument" value={p.selected} disabled={disabled} onChange={(e) => p.onSelect(Number(e.target.value))}>
        <option value="" disabled>Instrument wählen</option>
        {p.groups.map((g) => <optgroup key={g.name} label={g.name}>{g.items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</optgroup>)}
      </select>
      <BvTransport id="instru" name="instruMONK" disabled={disabled} />
    </>}>
      <div className="bv-body bv-noflow bv-wide">
        <BvKeys key={p.pads ? 'pads' : 'keys'} base={base} pads={p.pads} disabled={disabled} onDown={down} onUp={up} />
        <div className="bv-row" role="group" aria-label="Spielen">
          <BvToggle on={!p.pads} label="Tasten" disabled={disabled} onClick={() => p.onPads(false)} />
          <BvToggle on={p.pads} label="Pads" disabled={disabled} onClick={() => p.onPads(true)} />
          <UndoRedoControls pluginId="instru" />
          <span className="bv-gap" />
          <button type="button" aria-label="Oktave tiefer" disabled={disabled || octave <= 0} onClick={() => setOctave(octave - 1)}>−</button>
          <span className="bv-val">{bvNote(base)}</span>
          <button type="button" aria-label="Oktave höher" disabled={disabled || octave >= 7} onClick={() => setOctave(octave + 1)}>+</button>
        </div>
      </div>
    </BigViewFrame>
  );
}
