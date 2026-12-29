import React, { useMemo, useState } from 'react';
import { DX7_ALGORITHMS } from '../../core/instrument/dx7Algorithms';
import { DX7_PRESETS } from '../../core/instrument/dx7Presets';
import { parseDx7Sysex } from '../../core/instrument/dx7Sysex';
import type { Dx7OperatorParams, Dx7Patch } from '../../core/instrument/fmEngine';
import type { SyntiLayer } from '../../core/instrument/synti/patch';
import type { SyntiFmBank } from '../../core/instrument/synti/settings';
import { bankFromPatches, bankPatches } from '../../utils/syntiFmBank';
import { AmKnob, AmToggle } from '../am/amUi';
import { NamedSelect } from './SyntiControls';

const LFO_WAVES = ['DREIECK', 'SÄGE AB', 'SÄGE AUF', 'RECHTECK', 'SINUS', 'ZUFALL'];

function IntKnob({ label, title, value, min = 0, max = 99, def, onChange }: {
  label: string; title: string; value: number; min?: number; max?: number; def?: number; onChange: (v: number) => void;
}) {
  return <AmKnob size="xs" unit="int" label={label} title={title} value={value} min={min} max={max} def={def} onChange={(v) => onChange(Math.round(v))} />;
}

/** DX7-Klang einer Schicht: Auswahl, eigene SysEx-Bank, alle 6 Operatoren. */
export function SyntiFmEditor({ layer, bank, onLayer, onBank }: {
  layer: SyntiLayer; bank: SyntiFmBank | null; onLayer: (change: Partial<SyntiLayer>) => void; onBank: (bank: SyntiFmBank, first: Dx7Patch) => void;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [opIndex, setOpIndex] = useState(0);
  const loaded = useMemo(() => bankPatches(bank), [bank]);
  const patch = layer.fmPatch ?? DX7_PRESETS[layer.fm] ?? DX7_PRESETS[0];
  const edit = (change: Partial<Dx7Patch>) => onLayer({ fmPatch: { ...patch, ...change } });
  const op = patch.operators[opIndex];
  const editOp = (change: Partial<Dx7OperatorParams>) =>
    edit({ operators: patch.operators.map((o, i) => (i === opIndex ? { ...o, ...change } : o)) });
  const editLfo = (change: Partial<Dx7Patch['lfo']>) => edit({ lfo: { ...patch.lfo, ...change } });
  const quad = (list: readonly number[], i: number, v: number) => list.map((x, k) => (k === i ? v : x)) as [number, number, number, number];
  const carriers = DX7_ALGORITHMS[patch.algorithm - 1].carrierMask;
  const { lfo } = patch;

  const load = async (file: File) => {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const patches = parseDx7Sysex(bytes);
      onBank(bankFromPatches(file.name, patches), patches[0]);
      setNotice(`${patches.length} ${patches.length === 1 ? 'Klang' : 'Klänge'} geladen.`);
    } catch (e) {
      setNotice((e as Error).message);
    }
  };

  return (
    <>
      <div className="am-c-row">
        <span className="am-lbl">DX7</span>
        <select className="am-sel am-c-grow" aria-label="DX7-Klang" value={layer.fmPatch ? '' : `p${layer.fm}`}
          onChange={(e) => {
            const i = Number(e.target.value.slice(1));
            if (e.target.value.startsWith('p')) onLayer({ fm: i, fmPatch: null });
            else if (loaded[i]) onLayer({ fmPatch: loaded[i] });
          }}>
          {layer.fmPatch && <option value="">{layer.fmPatch.name.trim() || 'Bearbeitet'}</option>}
          <optgroup label="Eigene Klänge">{DX7_PRESETS.map((p, i) => <option key={p.name} value={`p${i}`}>{p.name}</option>)}</optgroup>
          {loaded.length > 0 && <optgroup label={bank?.name ?? 'Bank'}>{loaded.map((p, i) => <option key={i} value={`b${i}`}>{i + 1} {p.name}</option>)}</optgroup>}
        </select>
        <label className="am-tg" title="Eigene DX7-Bank oder einzelnen Klang laden (.syx)">
          SYX LADEN
          <input type="file" accept=".syx,.SYX" hidden aria-label="DX7-Bank laden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void load(f); e.target.value = ''; }} />
        </label>
      </div>
      {notice && <small className="am-hint" role="status">{notice}</small>}
      <details className="am-a-more">
        <summary>Operatoren · Algorithmus {patch.algorithm}</summary>
        <div className="am-c-row">
          <IntKnob label="Algo" title="Algorithmus (Verschaltung der 6 Operatoren)" value={patch.algorithm} min={1} max={32} def={1} onChange={(algorithm) => edit({ algorithm })} />
          <IntKnob label="Feedb." title="Rückkopplung" value={patch.feedback} max={7} def={0} onChange={(feedback) => edit({ feedback })} />
          <IntKnob label="Transp" title="Transponieren in Halbtönen" value={patch.transpose} min={-24} max={24} def={0} onChange={(transpose) => edit({ transpose })} />
          <IntKnob label="LFO→T" title="LFO auf Tonhöhe" value={lfo.pitchDepth} def={0} onChange={(pitchDepth) => editLfo({ pitchDepth, ...(lfo.pitchSens === 0 ? { pitchSens: 3 } : {}) })} />
          <IntKnob label="LFO→L" title="LFO auf Lautstärke (Tremolo)" value={lfo.ampDepth} def={0}
            onChange={(ampDepth) => edit({
              lfo: { ...lfo, ampDepth },
              // Ohne empfindlichen Operator bliebe der Regler wirkungslos.
              ...(ampDepth > 0 && !patch.operators.some((o) => o.ampModSens > 0)
                ? { operators: patch.operators.map((o, i) => (carriers & (1 << i) ? { ...o, ampModSens: 2 } : o)) } : {}),
            })} />
          {(lfo.pitchDepth > 0 || lfo.ampDepth > 0) && (
            <>
              <IntKnob label="Tempo" title="LFO-Tempo" value={lfo.speed} def={35} onChange={(speed) => editLfo({ speed })} />
              <IntKnob label="Verz." title="LFO setzt verzögert ein" value={lfo.delay} def={0} onChange={(delay) => editLfo({ delay })} />
              <NamedSelect label="LFO-Form" names={LFO_WAVES} value={lfo.wave} onChange={(wave) => editLfo({ wave })} />
            </>
          )}
        </div>
        <div className="am-seg" role="group" aria-label="Operator">
          {patch.operators.map((o, i) => (
            <button key={i} type="button" className={opIndex === i ? 'am-on' : ''} aria-pressed={opIndex === i} onClick={() => setOpIndex(i)}
              title={`Operator ${i + 1}: ${carriers & (1 << i) ? 'Träger (hörbar)' : 'Modulator (Klangfarbe)'}, Pegel ${o.level}`}>
              {i + 1}{carriers & (1 << i) ? ' ♪' : ''}
            </button>
          ))}
        </div>
        <div className="am-c-row">
          <IntKnob label="Pegel" title={`Operator ${opIndex + 1}: Pegel`} value={op.level} def={99} onChange={(level) => editOp({ level })} />
          {op.level > 0 && (
            <>
              <IntKnob label="Grob" title="Frequenzverhältnis" value={op.coarse} max={31} def={1} onChange={(coarse) => editOp({ coarse })} />
              <IntKnob label="Fein" title="Frequenzverhältnis fein" value={op.fine} def={0} onChange={(fine) => editOp({ fine })} />
              <IntKnob label="Verst." title="Verstimmung" value={op.detune} min={-7} max={7} def={0} onChange={(detune) => editOp({ detune })} />
              <IntKnob label="Anschl." title="Wirkung der Anschlagstärke" value={op.velocitySensitivity} max={7} def={2} onChange={(velocitySensitivity) => editOp({ velocitySensitivity })} />
              <IntKnob label="Key" title="Höhere Noten klingen kürzer" value={op.rateScaling} max={7} def={0} onChange={(rateScaling) => editOp({ rateScaling })} />
              {lfo.ampDepth > 0 && <IntKnob label="LFO" title="Wirkung des Tremolos auf diesen Operator" value={op.ampModSens} max={3} def={0} onChange={(ampModSens) => editOp({ ampModSens })} />}
              <AmToggle on={op.fixed} title="Feste Frequenz statt Verhältnis zur Note" onClick={() => editOp({ fixed: !op.fixed })}>FEST</AmToggle>
            </>
          )}
        </div>
        {op.level > 0 && (
          <div className="am-c-row" role="group" aria-label={`Hüllkurve Operator ${opIndex + 1}`}>
            {op.rates.map((r, i) => <IntKnob key={`r${i}`} label={`R${i + 1}`} title={`Hüllkurve: Tempo ${i + 1}`} value={r} def={99} onChange={(v) => editOp({ rates: quad(op.rates, i, v) })} />)}
            {op.levels.map((l, i) => <IntKnob key={`l${i}`} label={`L${i + 1}`} title={`Hüllkurve: Pegel ${i + 1}`} value={l} def={i < 3 ? 99 : 0} onChange={(v) => editOp({ levels: quad(op.levels, i, v) })} />)}
          </div>
        )}
      </details>
    </>
  );
}
