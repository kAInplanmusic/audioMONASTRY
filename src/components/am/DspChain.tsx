/** dspMONK · Mastering-Kette in einem Fenster (Betreiber 2026-12-29): freie Filter, dann dieselben Stufen wie masterMONK plus Limiter. */
import React, { useCallback, useMemo, useState } from 'react';
import { EQ_BAND_TYPES, EQ_CUT_SLOPES, eqTypeUsesGain, type EqBandType } from '../../../shared/eqBands';
import { chainResponseDb } from '../../../shared/eqMath';
import { writeLinkwitzTransform, type FilterKind, type FilterSpec } from '../../core/dsp/filterBank';
import { DSP_MAX_FILTERS, filterSpec } from '../../core/dsp/masterSuiteSettings';
import { sectionsMagnitude } from '../../core/dsp/crossover';
import { ResponseCanvas } from '../master/ResponseCanvas';
import { SuiteStageCards, useSuite } from '../master/SuiteControls';
import { AmCard, AmKnob, AmToggle } from './amUi';

const TYPE_LABEL: Record<FilterKind, string> = {
  peaking: 'PEQ (Glocke)', lowshelf: 'Low-Shelf', highshelf: 'High-Shelf', highpass: 'High-Pass', lowpass: 'Low-Pass', notch: 'Notch', bandpass: 'Bandpass', allpass: 'Allpass', tilt: 'Tilt', linkwitz: 'Linkwitz-Transformation',
};
const KINDS: readonly FilterKind[] = [...EQ_BAND_TYPES, 'linkwitz'];
type Entry = FilterSpec & { on?: boolean };
const SR = 48000;

function filtersDb(filters: readonly Entry[], freqs: readonly number[]): number[] {
  const active = filters.filter((f) => f.on !== false);
  const db = chainResponseDb(active.filter((f) => f.type !== 'linkwitz').map((f) => ({ type: f.type as EqBandType, freq: f.freq, q: f.q, gainDb: f.gain, slope: f.slope, matched: true })), freqs, SR);
  for (const f of active) {
    if (f.type !== 'linkwitz') continue;
    const c = new Float64Array(5);
    writeLinkwitzTransform(f.freq, f.q, f.targetFreq ?? 30, f.targetQ ?? 0.707, SR, c);
    freqs.forEach((hz, i) => { db[i] += 20 * Math.log10(Math.max(1e-6, sectionsMagnitude([c], hz, SR))); });
  }
  return db;
}

/** Filterliste (auch je Lautsprecherkanal verwendet). */
export function FilterList({ filters, max, disabled, selected, onSelect, onChange }: {
  filters: readonly Entry[]; max: number; disabled: boolean; selected: number; onSelect: (i: number) => void; onChange: (next: Entry[]) => void;
}) {
  const set = (i: number, change: Partial<Entry>) => onChange(filters.map((f, k) => (k === i ? { ...f, ...change } : f)));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {filters.map((f, i) => (
        <div key={i} className="am-knobs" role="group" aria-label={`Filter ${i + 1}`} onPointerDown={() => onSelect(i)} style={{ alignItems: 'center', justifyContent: 'flex-start', opacity: f.on === false ? 0.6 : 1, borderLeft: `2px solid ${i === selected ? 'var(--c)' : 'transparent'}`, paddingLeft: 6 }}>
          <AmToggle on={f.on !== false} disabled={disabled} ariaLabel={`Filter ${i + 1} ein/aus`} onClick={() => set(i, { on: f.on === false })}>{i + 1}</AmToggle>
          <select className="am-sel" aria-label={`Filter ${i + 1}: Typ`} value={f.type} disabled={disabled}
            onChange={(e) => set(i, e.target.value === 'linkwitz' ? { type: 'linkwitz', freq: 60, q: 0.9, gain: 0, targetFreq: 35, targetQ: 0.707 } : { type: e.target.value as FilterKind })}>
            {KINDS.map((k) => <option key={k} value={k}>{TYPE_LABEL[k]}</option>)}
          </select>
          <AmKnob size="s" value={f.freq} min={10} max={20000} def={1000} log unit="hz" label={f.type === 'linkwitz' ? 'Box f0' : 'Frequenz'} title={`Filter ${i + 1}: Frequenz`} disabled={disabled} onChange={(v) => set(i, { freq: v })} />
          {f.type !== 'linkwitz' && eqTypeUsesGain(f.type) && <AmKnob size="s" value={f.gain} min={-24} max={24} def={0} unit="db" label="Gain" title={`Filter ${i + 1}: Gain`} disabled={disabled} onChange={(v) => set(i, { gain: v })} />}
          <AmKnob size="s" value={f.q} min={0.1} max={18} def={0.707} log display={f.q.toFixed(2)} label={f.type === 'linkwitz' ? 'Box Q' : 'Q'} title={`Filter ${i + 1}: Güte`} disabled={disabled} onChange={(v) => set(i, { q: v })} />
          {(f.type === 'highpass' || f.type === 'lowpass') && (
            <select className="am-sel" aria-label={`Filter ${i + 1}: Steilheit`} value={f.slope ?? 12} disabled={disabled} onChange={(e) => set(i, { slope: Number(e.target.value) })}>
              {EQ_CUT_SLOPES.map((s) => <option key={s} value={s}>{s} dB/Okt.</option>)}
            </select>
          )}
          {f.type === 'linkwitz' && <>
            <AmKnob size="s" value={f.targetFreq ?? 30} min={10} max={200} def={30} log unit="hz" label="Ziel f" title={`Filter ${i + 1}: Zielfrequenz`} disabled={disabled} onChange={(v) => set(i, { targetFreq: v })} />
            <AmKnob size="s" value={f.targetQ ?? 0.707} min={0.3} max={2} def={0.707} display={(f.targetQ ?? 0.707).toFixed(2)} label="Ziel Q" title={`Filter ${i + 1}: Zielgüte`} disabled={disabled} onChange={(v) => set(i, { targetQ: v })} />
          </>}
          <button type="button" className="am-btn" aria-label={`Filter ${i + 1} löschen`} disabled={disabled} onClick={() => onChange(filters.filter((_f, k) => k !== i))}>✕</button>
        </div>
      ))}
      <button type="button" className="am-btn" style={{ alignSelf: 'flex-start' }} disabled={disabled || filters.length >= max}
        onClick={() => { onChange([...filters, { type: 'peaking', freq: 1000, gain: 0, q: 1, slope: 12 }]); onSelect(filters.length); }}>+ Filter</button>
    </div>
  );
}

/** Gespeicherte Filterliste lesen; „aus“ bleibt erhalten (anders als `filterSpecs` für den Ton). */
export function filterEntries(raw: unknown, max: number): Entry[] {
  return (Array.isArray(raw) ? raw.slice(0, max) : []).flatMap((entry): Entry[] => {
    const spec = filterSpec(entry);
    return spec ? [{ ...spec, ...((entry as Entry).on === false ? { on: false } : {}) }] : [];
  });
}

export const DspChain = React.memo(function DspChain({ disabled }: { disabled: boolean }) {
  const { suite, patch } = useSuite('dsp');
  const filters = useMemo(() => filterEntries(suite.filters, DSP_MAX_FILTERS), [suite.filters]);
  const [selected, setSelected] = useState(0);
  const on = suite.filtersOn !== false;
  const response = useCallback((freqs: readonly number[]) => filtersDb(filters, freqs), [filters]);
  const points = useMemo(() => { const db = response(filters.map((f) => f.freq)); return filters.map((f, i) => ({ freq: f.freq, db: db[i] })); }, [filters, response]);
  return (
    <>
      <AmCard title="Filter (EQ)" style={{ flex: '1 1 100%' }} right={<AmToggle on={on} disabled={disabled} ariaLabel="Filter ein/aus" onClick={() => patch('filtersOn', !on)}>{on ? 'AN' : 'AUS'}</AmToggle>}>
        <ResponseCanvas label="dspMONK-Filter: Punkt ziehen" on={on} response={response} points={points} selected={selected} disabled={disabled} onSelect={setSelected}
          onDrag={(i, freq, gain) => patch('filters', filters.map((f, k) => (k === i ? { ...f, freq: Math.round(freq), ...(f.type !== 'linkwitz' && eqTypeUsesGain(f.type) ? { gain } : {}) } : f)))} />
        <FilterList filters={filters} max={DSP_MAX_FILTERS} disabled={disabled} selected={selected} onSelect={setSelected} onChange={(next) => patch('filters', next)} />
      </AmCard>
      <SuiteStageCards pluginId="dsp" suite={suite} patch={patch} disabled={disabled} limiter />
      <span className="am-hint" style={{ flex: '1 1 100%' }}>Wirkt auf Main, PA, dein Abhören und den Export, vor masterMONK.</span>
    </>
  );
});
