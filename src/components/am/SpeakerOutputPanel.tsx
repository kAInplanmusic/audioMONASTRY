/**
 * dspMONK · Lautsprecher-Ausgang (Betreiber 2026-12-29)
 * =====================================================
 * Weichen, Matrix, Laufzeit, FIR-Raumkorrektur und Loudness für das PA-Gerät (`/master-out`).
 * Der Stand liegt in `dsp.output`, FIR-Dateien im Studio-Speicher des Servers.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { readPluginSettings, writePluginSettings } from '../../utils/pluginSettings';
import { storageRemove, storageSet } from '../../utils/storage';
import { useLivePluginSettings } from '../../hooks/useLivePluginSettings';
import { webRTCManager } from '../../utils/WebRTCManager';
import { CROSSOVER_TYPES, type CrossoverType } from '../../core/dsp/crossover';
import { encodeFir, parseFir } from '../../core/dsp/firImport';
import { LOUDNESS_RANGES, SPEAKER_CHANNEL_RANGES as CH, SPEAKER_LAYOUTS, SPEAKER_LIMIT_OFF_DB, SPEAKER_MAX_CHANNELS, SPEAKER_MAX_FIRS, SPEAKER_MAX_PEQ, SPEAKER_RANGES, speakerFirKey, speakerSettings } from '../../core/dsp/speakerSettings';
import { RangeKnob } from '../master/SuiteControls';
import { FilterList, filterEntries } from './DspChain';
import { AmCard, AmSeg, AmToggle } from './amUi';

type Raw = Record<string, unknown>;
const rec = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : {});
const readOutput = (): Raw => rec(readPluginSettings('dsp', { section: 'output' }));
const typeLabel = (t: CrossoverType): string => (t === 'off' ? 'aus' : `${t.startsWith('lr') ? 'Linkwitz-Riley' : 'Butterworth'} ${t.slice(2)} dB`);
const PHASES = [['iir', 'Latenzfrei'], ['fir', 'Linearphasig']] as const;

/** Zustand des PA-Geräts aus der Ausgänge-Liste des Servers. */
function usePaDevice(): { outputs?: number; notice?: string } | null {
  const [device, setDevice] = useState<{ outputs?: number; notice?: string } | null>(null);
  useEffect(() => webRTCManager.onSessionEndpoints((msg: { endpoints?: { mode?: string; report?: object | null }[] }) => {
    const pa = msg?.endpoints?.find((e) => e.mode === 'master-out');
    setDevice(pa ? { ...(pa.report ?? {}) } : null);
  }), []);
  return device;
}

export const SpeakerOutputPanel = React.memo(function SpeakerOutputPanel({ disabled }: { disabled: boolean }) {
  const [raw, setRaw] = useState<Raw>(readOutput);
  useLivePluginSettings<Raw>('dsp', (full) => setRaw(rec(full.output)));
  const [selected, setSelected] = useState(0), [filter, setFilter] = useState(0), [error, setError] = useState('');
  const device = usePaDevice();
  const s = useMemo(() => speakerSettings(raw), [raw]);
  const patch = useCallback((change: Raw) => {
    const next = { ...readOutput(), ...change };
    writePluginSettings('dsp', next, { section: 'output' });
    setRaw(next);
  }, []);
  const index = Math.min(selected, s.out.length - 1), channel = s.out[index];
  const channelRaw = Array.isArray(raw.out) ? rec(raw.out[index]) : {};
  const setChannel = (change: Raw) => patch({ out: s.out.map((c, i) => ({ ...c, peq: filterEntries(Array.isArray(raw.out) ? rec(raw.out[i]).peq : [], SPEAKER_MAX_PEQ), ...(i === index ? change : {}) })) });
  const importFir = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    try {
      const fir = parseFir(file.name, new Uint8Array(await file.arrayBuffer()));
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      storageSet(speakerFirKey(id), encodeFir(fir));
      patch({ firs: [...s.firs, { id, name: file.name, rate: fir.rate, taps: fir.channels[0].length, channels: fir.channels.length }] });
    } catch (cause) { setError((cause as Error).message); }
  };
  const removeFir = (id: string) => {
    storageRemove(speakerFirKey(id));
    patch({ firs: s.firs.filter((f) => f.id !== id), room: s.room === id ? null : s.room,
      out: s.out.map((c, i) => ({ ...c, peq: filterEntries(Array.isArray(raw.out) ? rec(raw.out[i]).peq : [], SPEAKER_MAX_PEQ), fir: c.fir?.id === id ? null : c.fir })) });
  };
  const outputs = device?.outputs ?? 0;
  return (
    <>
      <AmCard title="Lautsprecher-Ausgang" style={{ width: 270 }} right={<AmToggle on={s.on} disabled={disabled} ariaLabel="Lautsprecher-Ausgang ein/aus" onClick={() => patch({ on: !s.on, out: raw.out ?? SPEAKER_LAYOUTS.stereo.out })}>{s.on ? 'AN' : 'AUS'}</AmToggle>}>
        <select className="am-sel" aria-label="Aufbau laden" value="" disabled={disabled} onChange={(e) => { const layout = SPEAKER_LAYOUTS[e.target.value]; if (layout) { patch({ out: layout.out }); setSelected(0); } }}>
          <option value="">Aufbau laden …</option>
          {Object.entries(SPEAKER_LAYOUTS).map(([key, l]) => <option key={key} value={key}>{l.label}</option>)}
        </select>
        <AmSeg label="Art der Weichen" value={s.linear ? 'fir' : 'iir'} options={PHASES} disabled={disabled} onChange={(v) => patch({ linear: v === 'fir' })} />
        <div className="am-knobs">
          <RangeKnob range={SPEAKER_RANGES.volume} value={s.volume} unit="db" label="Lautstärke" title="Lautstärke am PA-Gerät" gold disabled={disabled} onChange={(v) => patch({ volume: v })} />
        </div>
        <span className="am-hint" role="status" data-testid="speaker-device">
          {!device ? 'Kein PA-Gerät verbunden (/master-out).' : outputs > 0 ? `PA-Gerät: ${outputs} Ausgänge` : 'PA-Gerät verbunden, Ton noch nicht aktiviert.'}
          {outputs > 0 && s.on && s.out.length > outputs ? `. Eingestellt sind ${s.out.length}: die übrigen fehlen.` : ''}
        </span>
        {device?.notice && <span className="am-hint" role="alert">{device.notice}</span>}
        <span className="am-hint">{s.linear ? 'Linearphasig: Phase bleibt gerade, der Ton kommt rund 43 ms später.' : 'Latenzfrei: klassische IIR-Weichen.'} {s.on ? 'Vorsicht: AUS gibt vollen Bereich auf Ausgang 1 und 2. Aktivboxen vorher abschalten. Der Ausgang bleibt an, auch wenn dspMONK aus ist.' : 'Aus: normales Stereo.'}</span>
      </AmCard>

      <AmCard title="Loudness" style={{ width: 210 }} right={<AmToggle on={s.loudness.on} disabled={disabled} ariaLabel="Loudness ein/aus" onClick={() => patch({ loudness: { ...s.loudness, on: !s.loudness.on } })}>{s.loudness.on ? 'AN' : 'AUS'}</AmToggle>}>
        <div className="am-knobs">
          <RangeKnob range={LOUDNESS_RANGES.ref} value={s.loudness.ref} unit="db" label="Referenz" title="Ab dieser Lautstärke keine Anhebung" disabled={disabled} onChange={(v) => patch({ loudness: { ...s.loudness, ref: v } })} />
          <RangeKnob range={LOUDNESS_RANGES.bass} value={s.loudness.bass} unit="db" label="Bass" title="Höchste Bass-Anhebung bei leisem Betrieb" disabled={disabled} onChange={(v) => patch({ loudness: { ...s.loudness, bass: v } })} />
          <RangeKnob range={LOUDNESS_RANGES.treble} value={s.loudness.treble} unit="db" label="Höhen" title="Höchste Höhen-Anhebung bei leisem Betrieb" disabled={disabled} onChange={(v) => patch({ loudness: { ...s.loudness, treble: v } })} />
        </div>
        <span className="am-hint">Gleicht bei leiser Lautstärke Bass und Höhen aus.</span>
      </AmCard>

      <AmCard title="Raumkorrektur (FIR)" style={{ flex: 1, minWidth: 240 }}>
        <label className="am-btn" style={{ alignSelf: 'flex-start' }}>FIR laden (WAV/Text)
          <input type="file" accept=".wav,.txt,.csv" hidden disabled={disabled || s.firs.length >= SPEAKER_MAX_FIRS} aria-label="FIR-Datei laden" onChange={(e) => { void importFir(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
        {error && <span className="am-hint" role="alert">{error}</span>}
        {s.firs.map((f) => (
          <div key={f.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <span className="am-hint am-mono" style={{ flex: 1 }}>{f.name} · {f.taps} Taps · {f.rate / 1000} kHz{f.channels === 2 ? ' · stereo' : ''}</span>
            <button type="button" className="am-btn" aria-label={`${f.name} löschen`} disabled={disabled} onClick={() => removeFir(f.id)}>✕</button>
          </div>
        ))}
        <select className="am-sel" aria-label="Raumkorrektur vor der Matrix" value={s.room ?? ''} disabled={disabled} onChange={(e) => patch({ room: e.target.value || null })}>
          <option value="">Raumkorrektur: keine</option>
          {s.firs.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
        <span className="am-hint">Zum Beispiel aus REW oder Acourate. Textdateien ohne Angabe gelten als 48 kHz.</span>
      </AmCard>

      <AmCard title="Ausgänge" style={{ flex: '1 1 100%' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }} role="group" aria-label="Ausgang wählen">
          {s.out.map((c, i) => <button key={i} type="button" className={`am-btn ${i === index ? 'am-pri' : ''}`} aria-pressed={i === index} style={{ opacity: c.mute ? 0.6 : 1 }} onClick={() => { setSelected(i); setFilter(0); }}>{i + 1} · {c.name}</button>)}
          <button type="button" className="am-btn" aria-label="Ausgang hinzufügen" disabled={disabled || s.out.length >= SPEAKER_MAX_CHANNELS} onClick={() => { patch({ out: [...(Array.isArray(raw.out) ? raw.out : s.out), {}] }); setSelected(s.out.length); }}>+</button>
          <button type="button" className="am-btn" aria-label="Letzten Ausgang entfernen" disabled={disabled || s.out.length <= 1} onClick={() => patch({ out: (Array.isArray(raw.out) ? raw.out : s.out).slice(0, -1) })}>−</button>
        </div>
        <div className="am-knobs" style={{ alignItems: 'center', justifyContent: 'flex-start' }}>
          <input className="am-input" aria-label="Name des Ausgangs" value={channel.name} maxLength={24} disabled={disabled} style={{ width: 130 }} onChange={(e) => setChannel({ name: e.target.value })} />
          <RangeKnob range={CH.l} value={channel.l} unit="pct" label="von Links" title="Matrix: Anteil linker Eingang" disabled={disabled} onChange={(v) => setChannel({ l: v })} />
          <RangeKnob range={CH.r} value={channel.r} unit="pct" label="von Rechts" title="Matrix: Anteil rechter Eingang" disabled={disabled} onChange={(v) => setChannel({ r: v })} />
          <RangeKnob range={CH.gain} value={channel.gain} unit="db" label="Pegel" title="Kanalpegel" disabled={disabled} onChange={(v) => setChannel({ gain: v })} />
          <RangeKnob range={CH.delay} value={channel.delay} display={`${channel.delay.toFixed(2)} ms`} label={`Delay · ${(channel.delay * 0.343).toFixed(2)} m`} title="Laufzeit (Delay)" disabled={disabled} onChange={(v) => setChannel({ delay: v })} />
          <label className="am-hint">genau <input type="number" className="am-input" aria-label="Laufzeit in ms" min={0} max={200} step={0.01} value={Number(channel.delay.toFixed(3))} disabled={disabled} style={{ width: 76 }} onChange={(e) => { const v = e.target.valueAsNumber; if (Number.isFinite(v)) setChannel({ delay: Math.max(0, Math.min(200, v)) }); }} /></label>
          <RangeKnob range={CH.limit} value={channel.limit} unit="db" display={channel.limit >= SPEAKER_LIMIT_OFF_DB ? 'AUS' : undefined} label="Limiter" title="Limiter-Schwelle des Kanals" disabled={disabled} onChange={(v) => setChannel({ limit: v })} />
          <AmToggle on={channel.invert} disabled={disabled} ariaLabel="Polarität umkehren" onClick={() => setChannel({ invert: !channel.invert })}>Ø</AmToggle>
          <AmToggle on={channel.mute} disabled={disabled} ariaLabel="Ausgang stumm" onClick={() => setChannel({ mute: !channel.mute })}>M</AmToggle>
        </div>
        <div className="am-knobs" style={{ alignItems: 'center', justifyContent: 'flex-start' }}>
          {([['hp', 'hpHz', 'High-Pass'], ['lp', 'lpHz', 'Low-Pass']] as const).map(([type, hz, label]) => (
            <React.Fragment key={type}>
              <label className="am-hint">{label} <select className="am-sel" aria-label={`Weiche ${label}`} value={channel[type]} disabled={disabled} onChange={(e) => setChannel({ [type]: e.target.value })}>
                {CROSSOVER_TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
              </select></label>
              <RangeKnob range={CH[hz]} value={channel[hz]} log unit="hz" label="Trennung" title={`${label}: Trennfrequenz`} disabled={disabled || channel[type] === 'off'} onChange={(v) => setChannel({ [hz]: v })} />
            </React.Fragment>
          ))}
          <label className="am-hint">FIR <select className="am-sel" aria-label="FIR des Ausgangs" value={channel.fir ? `${channel.fir.id}:${channel.fir.ch}` : ''} disabled={disabled} onChange={(e) => { const [id, ch] = e.target.value.split(':'); setChannel({ fir: id ? { id, ch: Number(ch) } : null }); }}>
            <option value="">keiner</option>
            {s.firs.flatMap((f) => (f.channels === 2 ? [0, 1] : [0]).map((ch) => <option key={`${f.id}:${ch}`} value={`${f.id}:${ch}`}>{f.name}{f.channels === 2 ? (ch ? ' (rechts)' : ' (links)') : ''}</option>))}
          </select></label>
        </div>
        <FilterList filters={filterEntries(channelRaw.peq, SPEAKER_MAX_PEQ)} max={SPEAKER_MAX_PEQ} disabled={disabled} selected={filter} onSelect={setFilter} onChange={(next) => setChannel({ peq: next })} />
      </AmCard>
    </>
  );
});
