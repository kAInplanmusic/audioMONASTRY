/**
 * TODO 2.6 I4: Tempo-Map-Liste im mixerMONK (Takt, BPM, Taktart).
 * Hinzufügen/Entfernen nur für den Halter (`disabled` sonst); gespeichert im
 * Session-Stand `desk.tempoMap` über den haltergebundenen mixerMONK-Schreibpfad.
 * Eine Rampe ist eine Reihe normaler Wechsel, einer je Takt: Audio-Uhr, Folger
 * und Exporte brauchen dafür keinen eigenen Weg.
 */
import React, { useState } from 'react';
import { TIME_SIGNATURES, sanitizeTimeSignature, type TimeSignature } from '../../core/audio/live/V2Metronome';
import { MAX_TEMPO_CHANGES, TEMPO_MAP_MAX_BAR, sanitizeTempoMap, tempoAtBar, tempoSegments, type TempoChange } from '../../core/audio/live/meter';

export function addTempoChange(map: readonly TempoChange[], change: TempoChange): TempoChange[] {
  return sanitizeTempoMap([...map.filter((c) => c.bar !== change.bar), change]);
}

export function removeTempoChange(map: readonly TempoChange[], bar: number): TempoChange[] {
  return sanitizeTempoMap(map.filter((c) => c.bar !== bar));
}

/**
 * Rampe über `bars` Takte bis `target`, ab dem in `bar − 1` geltenden Tempo:
 * je Takt ein gleich großer Schritt, der letzte trifft `target`. Wechsel im
 * Bereich werden ersetzt, Taktarten bleiben. `null`, wenn die Map nicht reicht.
 */
export function addTempoRamp(map: readonly TempoChange[], ramp: { bar: number; bars: number; target: number }, baseBpm: number, baseTimeSig: TimeSignature): TempoChange[] | null {
  const segs = tempoSegments(map, baseBpm, baseTimeSig);
  const from = tempoAtBar(ramp.bar - 1, segs).bpm;
  const steps = Array.from({ length: ramp.bars }, (_, i): TempoChange => ({
    bar: ramp.bar + i,
    bpm: Math.round((from + ((ramp.target - from) * (i + 1)) / ramp.bars) * 100) / 100,
    timeSig: tempoAtBar(ramp.bar + i, segs).timeSig,
  }));
  const next = [...map.filter((c) => c.bar < ramp.bar || c.bar >= ramp.bar + ramp.bars), ...steps];
  if (next.length > MAX_TEMPO_CHANGES || ramp.bar + ramp.bars - 1 > TEMPO_MAP_MAX_BAR) return null;
  return sanitizeTempoMap(next);
}

/** Tempoverlauf über die Takte (Stufen), Skala aus dem kleinsten und größten Tempo. */
function TempoGraph({ map, bpm, timeSig }: { map: readonly TempoChange[]; bpm: number; timeSig: TimeSignature }) {
  const segs = tempoSegments(map, bpm, timeSig);
  const lastBar = segs[segs.length - 1].bar;
  const endBar = lastBar + Math.max(2, Math.ceil(lastBar / 8));
  const lo = Math.min(...segs.map((s) => s.bpm));
  const hi = Math.max(...segs.map((s) => s.bpm));
  const x = (bar: number) => (((bar - 1) / (endBar - 1)) * 200).toFixed(2);
  const y = (v: number) => (hi === lo ? 16 : 28 - ((v - lo) / (hi - lo)) * 24).toFixed(2);
  const path = segs.map((s, i) => `${i === 0 ? 'M' : 'H'}${x(s.bar)}${i === 0 ? ',' : ' V'}${y(s.bpm)}`).join(' ');
  return (
    <svg viewBox="0 0 200 32" width={200} height={32} role="img" style={{ flexBasis: '100%', maxWidth: 200 }}
      aria-label={`Tempoverlauf: ${segs.map((s) => `Takt ${s.bar} ${s.bpm} BPM`).join(', ')}`}>
      <path d={`${path} H200`} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      {segs.filter((s, i) => i > 0 && s.timeSig !== segs[i - 1].timeSig).map((s) => (
        <line key={s.bar} x1={x(s.bar)} x2={x(s.bar)} y1={0} y2={32} stroke="currentColor" strokeDasharray="2 2" opacity={0.6}>
          <title>{`Takt ${s.bar}: ${s.timeSig}`}</title>
        </line>
      ))}
    </svg>
  );
}

export function TempoMapEditor({ map, bpm, timeSig, disabled, onChange }: {
  map: readonly TempoChange[];
  bpm: number;
  timeSig: TimeSignature;
  disabled: boolean;
  onChange: (next: TempoChange[]) => void;
}) {
  const [bar, setBar] = useState(9);
  const [newBpm, setNewBpm] = useState(Math.round(bpm));
  const [sig, setSig] = useState<TimeSignature>(timeSig);
  const [rampBars, setRampBars] = useState(4);
  const ramp = addTempoRamp(map, { bar, bars: rampBars, target: newBpm }, bpm, timeSig);
  const full = map.length >= MAX_TEMPO_CHANGES;
  return (
    <div className="am-tempomap" role="group" aria-label="Tempo-Map" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
      <span className="am-lbl" title="Tempo- und Taktartwechsel ab Taktanfang; Takt 1 = Projekt-BPM und -Taktart">Tempo-Map</span>
      {map.length === 0 ? <span className="am-hint">keine Wechsel</span> : null}
      {map.map((c) => (
        <span key={c.bar} className="am-tag" data-tempo-bar={c.bar}>
          T{c.bar} · {c.bpm} BPM · {c.timeSig.replace('/', ' / ')}
          <button type="button" className="am-btn" aria-label={`Wechsel in Takt ${c.bar} entfernen`} disabled={disabled}
            onClick={() => onChange(removeTempoChange(map, c.bar))}>×</button>
        </span>
      ))}
      <input type="number" aria-label="Takt des Wechsels" min={2} max={TEMPO_MAP_MAX_BAR} value={bar} disabled={disabled} style={{ width: 56 }}
        onChange={(e) => setBar(Math.max(2, Math.min(TEMPO_MAP_MAX_BAR, Math.round(Number(e.target.value) || 2))))} />
      <input type="number" aria-label="BPM des Wechsels" min={30} max={300} value={newBpm} disabled={disabled} style={{ width: 56 }}
        onChange={(e) => setNewBpm(Math.max(30, Math.min(300, Number(e.target.value) || 120)))} />
      <select className="am-sel" aria-label="Taktart des Wechsels" value={sig} disabled={disabled}
        onChange={(e) => setSig(sanitizeTimeSignature(e.target.value))}>
        {TIME_SIGNATURES.map((t) => <option key={t} value={t}>{t.replace('/', ' / ')}</option>)}
      </select>
      <button type="button" className="am-btn" disabled={disabled || full} title={full ? `höchstens ${MAX_TEMPO_CHANGES} Wechsel` : 'Wechsel hinzufügen'}
        onClick={() => onChange(addTempoChange(map, { bar, bpm: newBpm, timeSig: sig }))}>+ Wechsel</button>
      <input type="number" aria-label="Länge der Rampe in Takten" min={2} max={MAX_TEMPO_CHANGES} value={rampBars} disabled={disabled} style={{ width: 48 }}
        onChange={(e) => setRampBars(Math.max(2, Math.min(MAX_TEMPO_CHANGES, Math.round(Number(e.target.value) || 2))))} />
      <button type="button" className="am-btn" disabled={disabled || !ramp}
        title={ramp ? `In ${rampBars} Takten ab Takt ${bar} auf ${newBpm} BPM` : `höchstens ${MAX_TEMPO_CHANGES} Wechsel`}
        onClick={() => { if (ramp) onChange(ramp); }}>+ Rampe</button>
      {map.length > 0 ? <TempoGraph map={map} bpm={bpm} timeSig={timeSig} /> : null}
    </div>
  );
}
