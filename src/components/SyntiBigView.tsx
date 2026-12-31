/** syntisamplerMONK groß: Klaviatur oder Pads, dazu 16 Schritte. Die drei Bereiche (Synth, Sample, MPC) füllen denselben Rahmen. */
import React, { useState } from 'react';
import type { SyntiSectionId } from '../utils/syntiSession';
import { BigViewFrame } from './BigView';
import { BvToggle, BvTransport } from './BigViewParts';
import { UndoRedoControls } from './UndoRedoControls';

/** Welcher Bereich offen ist, weiß der Rahmen im Studio; beide Ansichten schalten denselben um. */
export interface SyntiBigSection { section: SyntiSectionId; onSection: (id: SyntiSectionId) => void; disabled: boolean }
const SECTIONS: readonly (readonly [SyntiSectionId, string])[] = [['synth', 'Synth'], ['sampler', 'Sample'], ['mpc', 'MPC']];

interface SyntiBigViewProps extends SyntiBigSection {
  status: string; sound?: React.ReactNode; surface: React.ReactNode; row?: React.ReactNode; side: React.ReactNode;
  steps: { on: boolean; label?: string }[]; stepsLabel: string; onStep: (i: number) => void;
  /** Laufender Schritt, −1 = steht. */
  stepNow: number; color: string; stepsDisabled?: boolean;
}

export function SyntiBigView(p: SyntiBigViewProps) {
  const [page, setPage] = useState(0);
  const pages = p.steps.length > 16 ? [0, 1] : [];
  const first = pages.length ? page * 16 : 0;
  return (
    <BigViewFrame id="syntisampler" name="syntisamplerMONK" tools={<>
      <span className="bv-info" role="status">{p.status}</span>
      {p.sound}
      <BvTransport id="syntisampler" name="syntisamplerMONK" disabled={p.disabled} />
    </>}>
      <div className="bv-body">
        {p.surface}
        <div className="bv-row" role="group" aria-label="Bereich">
          {SECTIONS.map(([id, label]) => <BvToggle key={id} on={p.section === id} label={label} onClick={() => p.onSection(id)} />)}
          <UndoRedoControls pluginId="syntisampler" />
          <span className="bv-gap" />
          {pages.map((n) => (
            <button key={n} type="button" className={Math.floor(p.stepNow / 16) === n ? 'bv-here' : ''} aria-pressed={page === n} onClick={() => setPage(n)}>{n ? '17–32' : '1–16'}</button>
          ))}
          {p.row}
        </div>
        <div className="bv-steps" role="group" aria-label={p.stepsLabel}>
          {p.steps.slice(first, first + 16).map((s, k) => {
            const i = first + k;
            return (
              <button key={i} type="button" className={p.stepNow === i ? 'bv-now' : ''} style={{ ['--sc' as string]: p.color }} aria-pressed={s.on}
                aria-label={`Step ${i + 1}`} disabled={p.disabled || p.stepsDisabled} onClick={() => p.onStep(i)}>{s.label ?? i + 1}</button>
            );
          })}
        </div>
        <div className="bv-side" role="group" aria-label="Klang">{p.side}</div>
      </div>
    </BigViewFrame>
  );
}
