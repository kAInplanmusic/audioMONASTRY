/** masterMONK · 15-Band-EQ (`suite.eq`, minimalphasig). Ist er an, ist eqMONK umgangen. */
import React, { useCallback, useMemo, useState } from 'react';
import { EQ_BAND_TYPES, MASTER_EQ_BANDS, eqTypeUsesGain, type EqBandType } from '../../../shared/eqBands';
import { chainResponseDb } from '../../../shared/eqMath';
import { masterEqSettings } from '../../core/dsp/masterSuiteSettings';
import { AmCard, AmFader, AmKnob, AmToggle } from '../am/amUi';
import { ResponseCanvas } from './ResponseCanvas';

const RANGE_DB = 12;
const LABELS = MASTER_EQ_BANDS.map(({ freq }) => (freq >= 1000 ? `${freq / 1000}k` : `${freq}`));
const TYPE_LABEL: Record<EqBandType, string> = {
  peaking: 'Glocke', lowshelf: 'Low-Shelf', highshelf: 'High-Shelf', highpass: 'Low-Cut', lowpass: 'High-Cut', notch: 'Notch', bandpass: 'Bandpass', allpass: 'Allpass', tilt: 'Tilt',
};
const tenth = (v: number) => Math.round(v * 10) / 10;

export const MasterEqCard = React.memo(function MasterEqCard({ raw, patch, disabled }: { raw: unknown; patch: (part: string, value: unknown) => void; disabled: boolean }) {
  const eq = useMemo(() => masterEqSettings(raw), [raw]);
  const [sel, setSel] = useState(7);
  const response = useCallback((freqs: readonly number[]) => {
    const bands = MASTER_EQ_BANDS.map((b, i) => ({ type: eq.types[i] as EqBandType, freq: b.freq, q: eq.qs[i], gainDb: eq.gains[i], matched: true }));
    return chainResponseDb(bands, freqs, 48000);
  }, [eq]);
  const points = useMemo(() => { const db = response(MASTER_EQ_BANDS.map((b) => b.freq)); return MASTER_EQ_BANDS.map((b, i) => ({ freq: b.freq, db: db[i] })); }, [response]);
  const set = <K extends 'gains' | 'qs' | 'types'>(key: K, index: number, value: (typeof eq)[K][number]) => patch('eq', { [key]: eq[key].map((v, i) => (i === index ? value : v)) });
  const setGain = (index: number, db: number) => set('gains', index, tenth(Math.max(-RANGE_DB, Math.min(RANGE_DB, db))));
  return (
    <AmCard title="15-Band-EQ" style={{ flex: '1 1 100%' }}
      right={<AmToggle on={eq.on} disabled={disabled} ariaLabel="15-Band-EQ ein/aus" onClick={() => patch('eq', { on: !eq.on, gains: eq.gains })}>{eq.on ? 'AN' : 'AUS'}</AmToggle>}>
      <ResponseCanvas label="masterMONK-EQ: Band antippen und ziehen" on={eq.on} response={response} points={points} selected={sel} disabled={disabled} onSelect={setSel} onDrag={(i, _f, db) => setGain(i, db)} />
      <div role="group" aria-label="15 Band-Fader" style={{ display: 'grid', gridTemplateColumns: 'repeat(15, minmax(0, 1fr))', gap: 2, justifyItems: 'center' }}>
        {LABELS.map((label, i) => (
          <div key={label} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', height: 110 }} onPointerDown={() => setSel(i)} onFocus={() => setSel(i)}>
            <AmFader value={(eq.gains[i] + RANGE_DB) / (2 * RANGE_DB)} def={0.5} label={`${label} Hz`} disabled={disabled} onChange={(v) => setGain(i, (v * 2 - 1) * RANGE_DB)} />
            <span className="am-mono" style={{ fontSize: 9, opacity: i === sel ? 1 : 0.75 }}>{label}</span>
          </div>
        ))}
      </div>
      <div className="am-knobs" style={{ alignItems: 'center' }}>
        <b className="am-mono">{LABELS[sel]} Hz</b>
        <select className="am-sel" aria-label="Filtertyp des Bands" value={eq.types[sel]} disabled={disabled} onChange={(e) => set('types', sel, e.target.value as EqBandType)}>
          {EQ_BAND_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
        </select>
        <AmKnob size="s" value={eq.gains[sel]} min={-RANGE_DB} max={RANGE_DB} def={0} unit="db" label="Gain" title="Band-Gain" disabled={disabled || !eqTypeUsesGain(eq.types[sel] as EqBandType)} onChange={(v) => setGain(sel, v)} />
        <AmKnob size="s" value={eq.qs[sel]} min={0.1} max={10} def={MASTER_EQ_BANDS[sel].q} log display={eq.qs[sel].toFixed(2)} label="Q" title="Band-Güte" disabled={disabled} onChange={(v) => set('qs', sel, v)} />
        <button type="button" className="am-btn" disabled={disabled} onClick={() => patch('eq', { gains: MASTER_EQ_BANDS.map(() => 0), qs: undefined, types: undefined })}>FLAT</button>
        <span className="am-hint">{eq.on ? 'Hat Vorrang: eqMONK ist umgangen.' : 'Aus: eqMONK regelt den Klang.'}</span>
      </div>
    </AmCard>
  );
});
