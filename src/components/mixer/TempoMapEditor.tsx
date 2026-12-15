/**
 * TODO 2.6 I4: Tempo-Map-Liste im mixerMONK (Takt, BPM, Taktart).
 * Hinzufügen/Entfernen nur für den Halter (`disabled` sonst); gespeichert im
 * Session-Stand `desk.tempoMap` über den haltergebundenen mixerMONK-Schreibpfad.
 */
import React, { useState } from 'react';
import { TIME_SIGNATURES, sanitizeTimeSignature, type TimeSignature } from '../../core/audio/live/V2Metronome';
import { MAX_TEMPO_CHANGES, TEMPO_MAP_MAX_BAR, sanitizeTempoMap, type TempoChange } from '../../core/audio/live/meter';

export function addTempoChange(map: readonly TempoChange[], change: TempoChange): TempoChange[] {
  return sanitizeTempoMap([...map.filter((c) => c.bar !== change.bar), change]);
}

export function removeTempoChange(map: readonly TempoChange[], bar: number): TempoChange[] {
  return sanitizeTempoMap(map.filter((c) => c.bar !== bar));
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
    </div>
  );
}
