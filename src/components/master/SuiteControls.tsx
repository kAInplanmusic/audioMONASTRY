/**
 * Bedienung der Mastering-Kette (Betreiber 2026-12-29), gemeinsam für masterMONK und dspMONK
 * =========================================================================================
 * Der Stand liegt im Session-Abschnitt `suite` des Plugins; Grenzen und Vorgaben kommen aus
 * `core/dsp/masterSuiteSettings.ts` (dieselbe Quelle wie der Ton). Pegelreduktionen zeigen den
 * fertigen Backend-Main, nie einen lokalen Ersatzwert.
 */
import React, { useCallback, useState } from 'react';
import { readPluginSettings, writePluginSettings } from '../../utils/pluginSettings';
import { useLivePluginSettings } from '../../hooks/useLivePluginSettings';
import { useBackendWaveform } from '../../hooks/useBackendWaveform';
import { COMP_RANGES, LIMIT_RANGES, MB_BAND_RANGES, MB_RANGES, SAT_RANGES, STEREO_MONO_OFF_HZ, STEREO_RANGES, suiteSettings, type Range } from '../../core/dsp/masterSuiteSettings';
import { AmCard, AmKnob, AmSeg, AmToggle, type AmKnobProps } from '../am/amUi';

type Raw = Record<string, unknown>;
const rec = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : {});

/** Kette eines Plugins: Rohstand und Teiländerung (`part` = `sat`, `comp`, … bzw. ganzer Wert bei Arrays). */
export function useSuite(pluginId: 'master' | 'dsp'): { suite: Raw; patch: (part: string, value: unknown) => void } {
  const [suite, setSuite] = useState<Raw>(() => rec(readPluginSettings(pluginId, { section: 'suite' })));
  // Ganzer Stand, damit auch ein Rückgängig auf „ohne Kette“ ankommt.
  useLivePluginSettings<Raw>(pluginId, (full) => setSuite(rec(full.suite)));
  const patch = useCallback((part: string, value: unknown) => {
    // Immer auf dem gespeicherten Stand aufsetzen: mehrere Regler dürfen sich nicht überschreiben.
    const saved = rec(readPluginSettings(pluginId, { section: 'suite' }));
    const next = { ...saved, [part]: value && typeof value === 'object' && !Array.isArray(value) ? { ...rec(saved[part]), ...value } : value };
    writePluginSettings(pluginId, next, { section: 'suite' });
    setSuite(next);
  }, [pluginId]);
  return { suite, patch };
}

export function RangeKnob({ range, value, ...props }: Omit<AmKnobProps, 'min' | 'max' | 'def'> & { range: Range }) {
  return <AmKnob size="s" {...props} value={value} min={range[0]} max={range[1]} def={range[2]} />;
}

function Reduction({ db }: { db: number | null }) {
  return <span className="am-hint am-mono" title="Größte Absenkung im fertigen Main">{db === null ? '–' : `−${db.toFixed(1)} dB`}</span>;
}

const BAND_NAMES = ['Bass', 'Mitte', 'Höhen'] as const;
const CHARACTERS = [['tape', 'Band'], ['tube', 'Röhre']] as const;

/** Karten Sättigung, Multiband, Bus-Kompressor, Stereobild; `limiter` nur für dspMONK. */
export function SuiteStageCards({ pluginId, suite, patch, disabled, limiter = false }: {
  pluginId: 'master' | 'dsp'; suite: Raw; patch: (part: string, value: unknown) => void; disabled: boolean; limiter?: boolean;
}) {
  const s = suiteSettings(suite), { value, state } = useBackendWaveform();
  const live = state === 'live' ? value : null, own = pluginId === 'master';
  const mbDb = live ? (own ? [live.mbLowDb, live.mbMidDb, live.mbHighDb] : [live.dspMbDb]) : [];
  const setBand = (index: number, change: object) => {
    const bands = Array.isArray(rec(suite.mb).bands) ? rec(suite.mb).bands as unknown[] : [];
    patch('mb', { bands: BAND_NAMES.map((_n, i) => ({ ...rec(bands[i]), ...(i === index ? change : {}) })) });
  };
  const power = (part: string, on: boolean, name: string) => (
    <AmToggle on={on} disabled={disabled} ariaLabel={`${name} ein/aus`} onClick={() => patch(part, { on: !on })}>{on ? 'AN' : 'AUS'}</AmToggle>
  );
  return (
    <>
      <AmCard title="Sättigung · Exciter" right={power('sat', s.sat.on, 'Sättigung')} style={{ flex: 1, minWidth: 220 }}>
        <div className="am-knobs">
          <RangeKnob range={SAT_RANGES.drive} value={s.sat.drive} unit="db" label="Drive" title="Sättigung: Wärme und Dichte" disabled={disabled} onChange={(v) => patch('sat', { drive: v })} />
          <RangeKnob range={SAT_RANGES.mix} value={s.sat.mix} unit="pct" label="Anteil" title="Sättigung: Anteil" disabled={disabled} onChange={(v) => patch('sat', { mix: v })} />
          <RangeKnob range={SAT_RANGES.exciter} value={s.sat.exciter} unit="pct" label="Exciter" title="Exciter: neue Obertöne in den Höhen" disabled={disabled} onChange={(v) => patch('sat', { exciter: v })} />
          <RangeKnob range={SAT_RANGES.exciterHz} value={s.sat.exciterHz} log unit="hz" label="ab" title="Exciter: Einsatzfrequenz" disabled={disabled} onChange={(v) => patch('sat', { exciterHz: v })} />
        </div>
        <AmSeg label="Charakter der Sättigung" value={s.sat.tube ? 'tube' : 'tape'} options={CHARACTERS} disabled={disabled} onChange={(v) => patch('sat', { tube: v === 'tube' })} />
      </AmCard>

      <AmCard title="Multiband-Kompressor" right={power('mb', s.mb.on, 'Multiband')} style={{ flex: 2, minWidth: 'min(420px, 100%)' }}>
        <div className="am-knobs">
          <RangeKnob range={MB_RANGES.low} value={s.mb.low} log unit="hz" label="Bass bis" title="Trennfrequenz Bass/Mitte" disabled={disabled} onChange={(v) => patch('mb', { low: v })} />
          <RangeKnob range={MB_RANGES.high} value={s.mb.high} log unit="hz" label="Höhen ab" title="Trennfrequenz Mitte/Höhen" disabled={disabled} onChange={(v) => patch('mb', { high: v })} />
        </div>
        {BAND_NAMES.map((name, i) => (
          <div key={name} className="am-knobs" role="group" aria-label={`Band ${name}`} style={{ alignItems: 'center' }}>
            <b className="am-mono" style={{ width: 48 }}>{name}</b>
            <RangeKnob range={MB_BAND_RANGES.threshold} value={s.mb.bands[i].threshold} unit="db" label="Thresh" title={`${name}: Threshold`} disabled={disabled} onChange={(v) => setBand(i, { threshold: v })} />
            <RangeKnob range={MB_BAND_RANGES.ratio} value={s.mb.bands[i].ratio} unit="x" label="Ratio" title={`${name}: Ratio`} disabled={disabled} onChange={(v) => setBand(i, { ratio: v })} />
            <RangeKnob range={MB_BAND_RANGES.attack} value={s.mb.bands[i].attack} log unit="int" label="Att ms" title={`${name}: Attack in ms`} disabled={disabled} onChange={(v) => setBand(i, { attack: v })} />
            <RangeKnob range={MB_BAND_RANGES.release} value={s.mb.bands[i].release} log unit="int" label="Rel ms" title={`${name}: Release in ms`} disabled={disabled} onChange={(v) => setBand(i, { release: v })} />
            <RangeKnob range={MB_BAND_RANGES.gain} value={s.mb.bands[i].gain} unit="db" label="Pegel" title={`${name}: Pegel`} disabled={disabled} onChange={(v) => setBand(i, { gain: v })} />
            {(own || i === 0) && <Reduction db={mbDb[i] ?? null} />}
          </div>
        ))}
      </AmCard>

      <AmCard title="Bus-Kompressor" right={power('comp', s.comp.on, 'Bus-Kompressor')} style={{ flex: 1, minWidth: 260 }}>
        <div className="am-knobs">
          <RangeKnob range={COMP_RANGES.threshold} value={s.comp.threshold} unit="db" label="Thresh" title="Bus-Kompressor: Threshold" disabled={disabled} onChange={(v) => patch('comp', { threshold: v })} />
          <RangeKnob range={COMP_RANGES.ratio} value={s.comp.ratio} unit="x" label="Ratio" title="Bus-Kompressor: Ratio" disabled={disabled} onChange={(v) => patch('comp', { ratio: v })} />
          <RangeKnob range={COMP_RANGES.attack} value={s.comp.attack} log unit="int" label="Att ms" title="Bus-Kompressor: Attack in ms" disabled={disabled} onChange={(v) => patch('comp', { attack: v })} />
          <RangeKnob range={COMP_RANGES.release} value={s.comp.release} log unit="int" label="Rel ms" title="Bus-Kompressor: Release in ms" disabled={disabled} onChange={(v) => patch('comp', { release: v })} />
          <RangeKnob range={COMP_RANGES.knee} value={s.comp.knee} unit="db" label="Knie" title="Bus-Kompressor: weiches Knie" disabled={disabled} onChange={(v) => patch('comp', { knee: v })} />
          <RangeKnob range={COMP_RANGES.makeup} value={s.comp.makeup} unit="db" label="Makeup" title="Bus-Kompressor: Aufholpegel" disabled={disabled} onChange={(v) => patch('comp', { makeup: v })} />
          <RangeKnob range={COMP_RANGES.mix} value={s.comp.mix} unit="pct" label="Mix" title="Bus-Kompressor: Anteil (parallel)" disabled={disabled} onChange={(v) => patch('comp', { mix: v })} />
        </div>
        <Reduction db={live ? (own ? live.glueDb : live.dspCompDb) : null} />
      </AmCard>

      <AmCard title="Stereobild" right={power('stereo', s.stereo.on, 'Stereobild')} style={{ flex: 1, minWidth: 180 }}>
        <div className="am-knobs">
          <RangeKnob range={STEREO_RANGES.width} value={s.stereo.width} unit="pct" label="Breite" title="Stereobreite: 0 % mono, 100 % unverändert" disabled={disabled} onChange={(v) => patch('stereo', { width: v })} />
          <RangeKnob range={STEREO_RANGES.monoHz} value={s.stereo.monoHz} log unit="hz" display={s.stereo.monoHz <= STEREO_MONO_OFF_HZ ? 'AUS' : undefined} label="Mono bis" title="Bässe unter dieser Frequenz mono" disabled={disabled} onChange={(v) => patch('stereo', { monoHz: v })} />
          <RangeKnob range={STEREO_RANGES.depth} value={s.stereo.depth} unit="pct" label="Tiefe" title="Raumtiefe (nur im Seitensignal)" disabled={disabled} onChange={(v) => patch('stereo', { depth: v })} />
        </div>
      </AmCard>

      <AmCard title={limiter ? 'Limiter' : 'Lautheit vor Limiter'} right={limiter ? power('limiter', s.limiter.on, 'Limiter') : undefined} style={{ width: 200 }}>
        <div className="am-knobs">
          <RangeKnob range={LIMIT_RANGES.gain} value={s.limiter.gain} unit="db" label="Lauter" title="Anhebung vor dem Limiter" gold disabled={disabled} onChange={(v) => patch('limiter', { gain: v })} />
          {limiter && <RangeKnob range={LIMIT_RANGES.ceiling} value={s.limiter.ceiling} unit="db" label="Ceiling" title="Limiter: Obergrenze" disabled={disabled} onChange={(v) => patch('limiter', { ceiling: v })} />}
          {limiter && <RangeKnob range={LIMIT_RANGES.release} value={s.limiter.release} log unit="int" label="Rel ms" title="Limiter: Release in ms" disabled={disabled} onChange={(v) => patch('limiter', { release: v })} />}
        </div>
        {limiter ? <Reduction db={live ? live.dspLimiterDb : null} /> : <span className="am-hint">Dahinter hält der Limiter fest −1 dBTP.</span>}
      </AmCard>
    </>
  );
}
