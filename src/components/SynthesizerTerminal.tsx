import React, { useState } from 'react';
import { useSyntiSection, useSyntiStep } from '../hooks/useSyntiSection';
import { PATCH_PARAMS, sanitizeLayer, type SyntiLayer, type SyntiPatch } from '../core/instrument/synti/patch';
import { PRESET_GROUPS, SYNTI_PRESETS } from '../core/instrument/synti/presets';
import { NOTE_STEPS } from '../core/instrument/synti/settings';
import { AmCard, AmKnob, AmToggle } from './am/amUi';
import { noteName, ParamKnob, SyntiKeys } from './synti/SyntiControls';
import { SyntiLayerCard } from './synti/SyntiLayerCard';
import { SyntiModFx } from './synti/SyntiModFx';

/**
 * Synth des syntisamplerMONK: ein Klang aus bis zu vier Schichten, dazu ein
 * Notenmuster mit 16 Schritten. Die Oberfläche ändert nur den Session-Stand;
 * gerechnet wird im Worklet (`SyntiBank`).
 */
export const SynthesizerTerminal: React.FC = React.memo(function SynthesizerTerminal() {
  const [synth, change] = useSyntiSection('synth');
  const [selected, setSelected] = useState(0);
  const [octave, setOctave] = useState(3);
  const [selStep, setSelStep] = useState(0);
  const [drawNote, setDrawNote] = useState(48);
  const step = useSyntiStep(NOTE_STEPS);
  const { patch, notes } = synth;
  const layerIndex = Math.min(selected, patch.layers.length - 1);
  // Verstellte Klänge stehen als eigener Eintrag da; so holt die Auswahl das Original zurück.
  const json = JSON.stringify(patch);
  const preset = SYNTI_PRESETS.findIndex((p) => p.patch.name === patch.name && JSON.stringify(p.patch) === json);

  const setPatch = (update: Partial<SyntiPatch>) => change((s) => ({ ...s, patch: { ...s.patch, ...update } }));
  const setLayer = (i: number, update: Partial<SyntiLayer>) =>
    change((s) => ({ ...s, patch: { ...s.patch, layers: s.patch.layers.map((l, k) => (k === i ? { ...l, ...update } : l)) } }));
  const setNote = (i: number, note: number) => change((s) => ({ ...s, notes: s.notes.map((n, k) => (k === i ? note : n)) }));

  return (
    <div className="am-rackrow">
      <AmCard title="Klang" style={{ width: 236 }}
        right={<AmToggle on={patch.mono} title="Einstimmig (Bass, Lead)" onClick={() => setPatch({ mono: !patch.mono })}>MONO</AmToggle>}>
        <select className="am-sel" aria-label="Klang wählen" value={preset} onChange={(e) => { setSelected(0); change((s) => ({ ...s, patch: SYNTI_PRESETS[Number(e.target.value)].patch })); }}>
          {preset < 0 && <option value={-1}>{patch.name} (geändert)</option>}
          {PRESET_GROUPS.map((group) => (
            <optgroup key={group} label={group}>
              {SYNTI_PRESETS.map((p, i) => (p.group === group ? <option key={i} value={i}>{p.patch.name}</option> : null))}
            </optgroup>
          ))}
        </select>
        <div className="am-knobs">
          {(['gain', 'width', 'glide'] as const).map((k) => <ParamKnob key={k} p={PATCH_PARAMS[k]} value={patch[k]} onChange={(key, v) => setPatch({ [key]: v })} />)}
        </div>
        <div className="am-c-row">
          <button type="button" className="am-tg" aria-label="Oktave tiefer" disabled={octave <= 0} onClick={() => setOctave(octave - 1)}>−</button>
          <SyntiKeys base={12 * (octave + 1)} />
          <button type="button" className="am-tg" aria-label="Oktave höher" disabled={octave >= 7} onClick={() => setOctave(octave + 1)}>＋</button>
        </div>
      </AmCard>

      <SyntiLayerCard patch={patch} index={layerIndex} bank={synth.bank} onSelect={setSelected} onLayer={setLayer}
        onAdd={() => { setSelected(patch.layers.length); setPatch({ layers: [...patch.layers, sanitizeLayer({})] }); }}
        onRemove={(i) => { setSelected(Math.max(0, i - 1)); setPatch({ layers: patch.layers.filter((_, k) => k !== i) }); }}
        onBank={(bank, first) => change((s) => ({ ...s, bank, patch: { ...s.patch, layers: s.patch.layers.map((l, k) => (k === layerIndex ? { ...l, fmPatch: first } : l)) } }))} />

      <SyntiModFx patch={patch} onPatch={setPatch} />

      <AmCard title="Notenmuster · 16" style={{ flexBasis: '100%' }}
        right={<span className="am-c-stat" data-live-value="step">{step < 0 ? 'STEHT' : `STEP ${step + 1}/16`}</span>}>
        <div className="am-c-row" style={{ flexWrap: 'nowrap', gap: 10 }}>
          <AmKnob size="xs" value={notes[selStep] || drawNote} min={12} max={108} def={48} display={noteName(notes[selStep] || drawNote)} label={`Note ${selStep + 1}`}
            title={`Tonhöhe von Schritt ${selStep + 1}`}
            onChange={(v) => { const n = Math.round(v); setDrawNote(n); if (notes[selStep]) setNote(selStep, n); }} />
          <AmKnob size="xs" value={synth.gate} min={0.1} max={16} log def={0.8} display={`${synth.gate.toFixed(1)}/16`} label="Länge" title="Notenlänge in Sechzehnteln"
            onChange={(v) => change((s) => ({ ...s, gate: Math.round(v * 10) / 10 }))} />
          <div className="am-c-seq am-c-st am-c-grow" role="group" aria-label="Notenmuster">
            <span className="am-c-trk am-on">SYNTH</span>
            {notes.map((n, i) => (
              <button type="button" key={i} aria-label={`Step ${i + 1} ${n > 0 ? 'aus' : 'an'}`} aria-pressed={n > 0}
                className={`am-stp ${n > 0 ? 'am-v2' : ''} ${i % 4 === 0 ? 'am-q' : ''} ${step === i ? 'am-ph' : ''} ${selStep === i ? 'am-c-pick' : ''}`}
                onClick={() => { setSelStep(i); setNote(i, n > 0 ? 0 : drawNote); }}>
                {n > 0 ? noteName(n) : i + 1}
              </button>
            ))}
          </div>
        </div>
      </AmCard>
    </div>
  );
});
