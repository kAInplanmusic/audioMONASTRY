/** effectMONK groß: XY-Feld für Anteil und Rückkopplung, Charaktere darunter. Werte und Schreibweg kommen aus dem EffectRack. */
import React from 'react';
import { AmKnob, AmXyPad } from './am/amUi';
import { BigViewFrame } from './BigView';
import { BvToggle } from './BigViewParts';
import { UndoRedoControls } from './UndoRedoControls';

type Fx = Record<'wet' | 'feedback' | 'rate' | 'depth', number>;
type Range = Record<string, { def: number; min: number; max: number }>;

interface EffectBigViewProps {
  fx: Fx; range: Range; onChange: (change: Partial<Fx>) => void;
  characters: readonly { id: string; name: string; hint: string; on: boolean; pick: () => void }[];
  disabled: boolean;
}

export function EffectBigView(p: EffectBigViewProps) {
  const { fx, range, disabled } = p;
  // XY-Feld rechnet in −1…1, die Werte in ihren eigenen Grenzen.
  const toXy = (key: keyof Fx) => ((fx[key] - range[key].min) / (range[key].max - range[key].min)) * 2 - 1;
  const fromXy = (key: keyof Fx, v: number) => range[key].min + ((v + 1) / 2) * (range[key].max - range[key].min);
  const active = p.characters.find((c) => c.on);
  return (
    <BigViewFrame id="effect" name="effectMONK" tools={<span className="bv-info" role="status">{active ? active.name : 'Eigener Klang'} · {Math.round(fx.wet * 100)} % Effekt</span>}>
      <div className="bv-body bv-noflow">
        <div className="bv-xy">
          <AmXyPad x={toXy('feedback')} y={toXy('wet')} disabled={disabled} label="Effekt spielen" xLabel="Feedback" yLabel="Wet" grid
            onChange={(x, y) => p.onChange({ feedback: fromXy('feedback', x), wet: fromXy('wet', y) })} />
          <span className="bv-xl">Feedback →</span><span className="bv-yl">Wet ↑</span>
        </div>
        <div className="bv-row" role="group" aria-label="Effekt-Charakter">
          {p.characters.map((c) => <BvToggle key={c.id} on={c.on} label={c.name} title={c.hint} disabled={disabled} onClick={c.pick} />)}
          <span className="bv-gap" />
          <UndoRedoControls pluginId="effect" />
        </div>
        <div className="bv-side" role="group" aria-label="Modulation">
          <AmKnob size="l" value={fx.rate} min={range.rate.min} max={range.rate.max} def={range.rate.def} log unit="raw" label="Rate" title="Modulationsrate" disabled={disabled} onChange={(v) => p.onChange({ rate: v })} />
          <AmKnob size="l" value={fx.depth} min={range.depth.min} max={range.depth.max} def={range.depth.def} unit="pct" label="Depth" title="Modulationstiefe" disabled={disabled} onChange={(v) => p.onChange({ depth: v })} />
        </div>
      </div>
    </BigViewFrame>
  );
}
