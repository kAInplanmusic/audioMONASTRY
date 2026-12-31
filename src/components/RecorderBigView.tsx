/** recordMONK groß: Aufnahme, Wellenform und letzte Takes in Fingergröße. Alles kommt aus dem RecorderTerminal. */
import React from 'react';
import type { CountInBars } from '../core/audio/live/countIn';
import { BigViewFrame } from './BigView';
import { BvToggle, onTouch } from './BigViewParts';
import { UndoRedoControls } from './UndoRedoControls';

const COUNT_IN: readonly (readonly [CountInBars, string])[] = [[0, 'Sofort'], [1, '1 Takt'], [2, '2 Takte']];

interface RecorderBigViewProps {
  sources: readonly string[]; source: string; onSource: (s: string) => void;
  recording: boolean; counting: boolean; count: number; time: string; onRecord: () => void;
  countIn: CountInBars; onCountIn: (bars: CountInBars) => void;
  punch: { enabled: boolean; inBar: number; outBar: number }; onPunch: () => void;
  onRetro: () => void; stems: boolean; onStems: () => void;
  /** Neueste zuerst; `url` fehlt, solange nichts zum Abhören da ist. */
  takes: readonly { id: number; name: string; duration: string; url?: string }[]; onPlayTake: (url: string) => void;
  /** Letzte Rückmeldung (Punch, Übernahme, Stems, Vorzähler). */
  info: string | null;
  scope: React.ReactNode; meters: React.ReactNode;
  disabled: boolean; isHolder: boolean;
}

export function RecorderBigView(p: RecorderBigViewProps) {
  const busy = p.recording || p.counting;
  const state = p.recording ? 'Aufnahme läuft' : p.counting ? `Vorzähler ${p.count > 0 ? p.count : '…'}` : p.info ?? 'Bereit';
  return (
    <BigViewFrame id="record" name="recordMONK" tools={<>
      <span className="bv-info" role="status" title={state}>{state}</span>
      <select className="am-sel" aria-label="Aufnahmequelle" value={p.source} disabled={p.disabled || busy} onChange={(e) => p.onSource(e.target.value)}>
        {p.sources.map((s) => <option key={s} value={s}>{s}</option>)}
      </select>
    </>}>
      <div className="bv-body bv-rec">
        <div className="bv-recmain">
          <button type="button" className="bv-recb" aria-pressed={busy} disabled={p.disabled} aria-label={busy ? 'Aufnahme stoppen' : 'Aufnahme starten'} onClick={p.onRecord}>
            <i /><b>{p.time}</b>
          </button>
          <div className="bv-scope">{p.scope}</div>
        </div>
        <div className="bv-row" role="group" aria-label="Vorzähler">
          {COUNT_IN.map(([bars, label]) => (
            <BvToggle key={bars} on={p.countIn === bars} label={label} disabled={p.disabled || busy} title={bars ? 'Vorzählen, dann aufnehmen' : 'Ohne Vorzähler'} onClick={() => p.onCountIn(bars)} />
          ))}
          <span className="bv-gap" />
          <UndoRedoControls pluginId="record" />
        </div>
        <div className="bv-takes" role="group" aria-label="Letzte Takes">
          {p.takes.length === 0 && <span>Noch keine Aufnahme</span>}
          {p.takes.slice(0, 4).map((t, i) => (
            <button key={t.id} type="button" disabled={p.disabled || !t.url} title={t.name} aria-label={`Take ${p.takes.length - i} anhören`} {...onTouch(() => p.onPlayTake(t.url!))}>▶ Take {p.takes.length - i} · {t.duration}</button>
          ))}
        </div>
        <div className="bv-side" role="group" aria-label="Pegel und Aufnahmeart">
          <div className="bv-meter">{p.meters}</div>
          <BvToggle on={p.punch.enabled} label="Punch" disabled={!p.isHolder || busy} title={`Nur Takt ${p.punch.inBar} bis ${p.punch.outBar} aufnehmen (Bereich im Studio)`} onClick={p.onPunch} />
          <button type="button" disabled={!p.isHolder} title="Die letzten 60 Sekunden als Take übernehmen" aria-label="Letzte 60 Sekunden übernehmen" onClick={p.onRetro}>−60 s</button>
          <BvToggle on={p.stems} label="Stems" disabled={!p.isHolder} title="Alle Kanäle getrennt aufnehmen" onClick={p.onStems} />
        </div>
      </div>
    </BigViewFrame>
  );
}
