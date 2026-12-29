/**
 * dspMONK (Betreiber 2026-12-29)
 * ==============================
 * Kette:   Mastering in einem Fenster auf dem Main (`DspChain`, Abschnitt `suite`).
 * Ausgang: Weichen, Matrix, Laufzeit und Raumkorrektur am PA-Gerät (`SpeakerOutputPanel`, `output`).
 * Quellen: Filter, Saturator, Kompressor und Limiter je Quelle vor dem Pult (`SourceDspStage`,
 *          `backendMain`); welche Quelle, wählt `BackendMainProcessorControls` (`targets`).
 */
import React, { useEffect, useRef, useState } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { readPluginSettings, writePluginSettings } from '../../utils/pluginSettings';
import { useLivePluginSettings } from '../../hooks/useLivePluginSettings';
import { DSP_RACK_SECTION, dspRackSettings } from '../../core/session/dspSettingsSections';
import { usePluginState } from '../../hooks/usePluginState';
import { webRTCManager } from '../../utils/WebRTCManager';
import { DspChain } from './DspChain';
import { SpeakerOutputPanel } from './SpeakerOutputPanel';
import { AmCard, AmKnob, AmSeg, AmToggle, AmTabs, AmLed } from './amUi';

type ModuleId = 'filter' | 'sat' | 'comp' | 'lim';

interface DspState {
  /** Filter */
  filterOn: boolean;
  cutoff: number;
  resonance: number;
  /** Saturator */
  satOn: boolean;
  drive: number;
  /** Filtertiefe bei eingeschaltetem Filter (`backendMain.depth`). */
  depth: number;
  /** Kompressor */
  compOn: boolean;
  compThreshold: number;
  compRatio: number;
  compMakeup: number;
  /** Limiter */
  limOn: boolean;
  limThreshold: number;
  limRatio: number;
  limCeiling: number;
}

const MODULES: { id: ModuleId; label: string; icon: string }[] = [
  { id: 'filter', label: 'Filter', icon: '🔍' },
  { id: 'sat', label: 'Saturator', icon: '🔥' },
  { id: 'comp', label: 'Kompressor', icon: '📊' },
  { id: 'lim', label: 'Limiter', icon: '🧱' },
];

const MIN_LIMITER_CEILING_DB = -12;
const DEFAULT_LIMITER_CEILING_DB = -1;

const DEFAULTS: DspState = {
  filterOn: false,
  cutoff: 20000,
  resonance: 0.5,
  satOn: false,
  drive: 0.3,
  depth: 0.2,
  compOn: false,
  compThreshold: -18,
  compRatio: 3,
  compMakeup: 0,
  limOn: false,
  limThreshold: -6,
  limRatio: 20,
  limCeiling: DEFAULT_LIMITER_CEILING_DB,
};

// H1–H4: eigener Abschnitt `dsp.rack` (alter flacher Stand wird übernommen).
// Alle Schalter zeigen den Main-Abschnitt; ohne ihn ist die Stufe aus.
function restore(full: Record<string, unknown> | null = readPluginSettings('dsp')): DspState {
  const raw = dspRackSettings(full) as Partial<DspState> | null;
  const main = (full?.backendMain ?? {}) as Record<string, unknown>;
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const depth = num(main.depth, 0), drive = num(main.drive, 0);
  const ceiling = main.limCeiling ?? raw?.limCeiling;
  // The old 0.98 default was linear. A saved value in the dB control's
  // actual range remains valid, including 0 dB.
  const limCeiling = typeof ceiling === 'number' && Number.isFinite(ceiling)
    && ceiling >= MIN_LIMITER_CEILING_DB && ceiling <= 0
    ? ceiling
    : DEFAULT_LIMITER_CEILING_DB;
  return {
    ...DEFAULTS, ...raw, limCeiling,
    compOn: main.compOn === true, limOn: main.limOn === true,
    ...Object.fromEntries(DYNAMICS_VALUES.map((k) => [k, num(main[k], num(raw?.[k], DEFAULTS[k]))])),
    filterOn: depth > 0, depth: depth > 0 ? depth : DEFAULTS.depth,
    cutoff: num(main.cutoff, num(raw?.cutoff, DEFAULTS.cutoff)),
    resonance: num(main.resonance, num(raw?.resonance, DEFAULTS.resonance)),
    satOn: drive > 0, drive: drive > 0 ? drive : (num(raw?.drive, 0) || DEFAULTS.drive),
  };
}

/** Werte von Kompressor und Limiter, gleiche Namen in Rack und Main-Abschnitt. */
const DYNAMICS_VALUES = ['compThreshold', 'compRatio', 'compMakeup', 'limThreshold', 'limRatio'] as const;
const MAIN_KEYS = ['filterOn', 'cutoff', 'resonance', 'satOn', 'drive', 'compOn', 'limOn', 'limCeiling', ...DYNAMICS_VALUES] as const;

/** dB-Wert (negativ) → linearer Pegel für den Limiter-Ceiling. */
const dbToLin = (db: number) => Math.pow(10, db / 20);

/** Lokaler Worklet-Weg ohne V2-Senke; im V2-Pfad ohne Wirkung (Quelle dort: `dsp.backendMain`). */
function applyToEngine(s: DspState): void {
  try {
    audioEngine.setDspParam({
      filterCutoff: s.cutoff,
      resonance: s.resonance,
      depth: s.filterOn ? s.depth : 0,
      drive: s.satOn ? s.drive : 0,
    });
    audioEngine.setMasteringParams({
      threshold: s.limOn ? s.limThreshold : (s.compOn ? s.compThreshold : 0),
      ratio: s.limOn ? s.limRatio : (s.compOn ? s.compRatio : 1),
      makeup: s.compOn ? s.compMakeup : 0,
      ceiling: s.limOn ? dbToLin(s.limCeiling) : 1,
    });
  } catch { /* Engine noch nicht bereit – Stand bleibt */ }
}

/** Alle vier Module → `dsp.backendMain` (übrige Felder wie `targets` bleiben stehen). */
function writeMain(s: DspState): void {
  const saved = readPluginSettings<Record<string, unknown>>('dsp', { section: 'backendMain' }) ?? {};
  writePluginSettings('dsp', {
    ...saved, cutoff: s.cutoff, resonance: s.resonance, depth: s.filterOn ? s.depth : 0, drive: s.satOn ? s.drive : 0,
    compOn: s.compOn, limOn: s.limOn, limCeiling: s.limCeiling,
    ...Object.fromEntries(DYNAMICS_VALUES.map((k) => [k, s[k]])),
  }, { section: 'backendMain' });
}

const VIEWS = [['chain', 'Mastering-Kette'], ['speakers', 'Lautsprecher-Ausgang'], ['sources', 'Quellen']] as const;

export const DspRack = React.memo(function DspRack() {
  const { lockStatus } = usePluginState('dsp');
  const holder = lockStatus.active && lockStatus.lockedBy === webRTCManager.userId;
  const [view, setView] = useState<(typeof VIEWS)[number][0]>('chain');
  return (
    <div className="am-rackrow" data-testid="dsp-rack">
      <div style={{ flex: '1 1 100%' }}><AmSeg label="dspMONK-Bereich" value={view} options={VIEWS} onChange={setView} /></div>
      {view === 'chain' ? <DspChain disabled={!holder} /> : view === 'speakers' ? <SpeakerOutputPanel disabled={!holder} /> : null}
      {/* Bleibt eingehängt: folgt dem Session-Stand auch, wenn ein anderer Bereich offen ist. */}
      <div className="am-rackrow" hidden={view !== 'sources'} style={view === 'sources' ? { flex: '1 1 100%' } : { display: 'none' }}><DspSources /></div>
    </div>
  );
});

const DspSources = React.memo(function DspSources() {
  const [state, setState] = useState<DspState>(() => restore());
  const [active, setActive] = useState<ModuleId>('filter');

  useEffect(() => {
    applyToEngine(state);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nur beim Einhängen
  }, []);

  // Externer Session-Stand (Undo/Redo, KI-Delegation) → Anzeige und Engine
  const appliedRef = useRef<string | null>(null);
  useLivePluginSettings<Record<string, unknown>>('dsp', (full) => {
    const next = restore(full);
    const json = JSON.stringify(next);
    if (json === appliedRef.current) return;
    appliedRef.current = json;
    applyToEngine(next);
    setState(next);
  });

  useEffect(() => {
    const json = JSON.stringify(state);
    if (json === appliedRef.current) return;
    appliedRef.current = json;
    writePluginSettings('dsp', state, { section: DSP_RACK_SECTION });
  }, [state]);

  const patch = (p: Partial<DspState>) => {
    const next = { ...state, ...p };
    if (MAIN_KEYS.some((k) => k in p)) writeMain(next);
    applyToEngine(next);
    setState(next);
  };

  return (
    <>
      {/* Modulwahl */}
      <AmCard title="DSP-Module" style={{ width: 220 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {MODULES.map((m) => {
            const on = m.id === 'filter' ? state.filterOn : m.id === 'sat' ? state.satOn : m.id === 'comp' ? state.compOn : state.limOn;
            return (
              <button
                key={m.id}
                type="button"
                className={`am-btn ${active === m.id ? 'am-pri' : ''}`}
                onClick={() => setActive(m.id)}
                aria-pressed={active === m.id}
                aria-label={`Modul ${m.label}`}
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
              >
                <span>{m.icon} {m.label}</span>
                <AmLed on={on} color={on ? 'ok' : 'lock'} size="xs" />
              </button>
            );
          })}
        </div>
      </AmCard>

      {/* Parameter */}
      <AmCard title={MODULES.find((m) => m.id === active)?.label ?? 'Parameter'} style={{ flex: 1, minWidth: 460 }}>
        <AmTabs
          tabs={MODULES.map((m) => ({ id: m.id, label: m.label }))}
          active={active}
          onChange={(id: string) => setActive(id as ModuleId)}
        />
        <div id={`panel-${active}`} role="tabpanel" aria-labelledby={`tab-${active}`}>
          {active === 'filter' && (
            <>
              <div className="am-row am-c" style={{ gap: 10, marginTop: 12 }}>
                <AmToggle on={state.filterOn} onClick={() => patch({ filterOn: !state.filterOn })} kind="m" ariaLabel="Filter ein/aus">
                  {state.filterOn ? 'ON' : 'OFF'}
                </AmToggle>
                <AmLed on={state.filterOn} color={state.filterOn ? 'ok' : 'lock'} size="s" label="Filter" />
              </div>
              <div className="am-knobs" style={{ marginTop: 10 }}>
                <AmKnob size="s" value={state.cutoff} min={20} max={20000} def={20000} log unit="hz" label="Cutoff" title="Eckfrequenz des Tiefpasses" onChange={(v) => patch({ cutoff: v })} disabled={!state.filterOn} />
                <AmKnob size="s" value={state.resonance} min={0.1} max={1} def={0.5} unit="pct" label="Resonanz" title="Güte Q (0,1–1)" onChange={(v) => patch({ resonance: v })} disabled={!state.filterOn} />
              </div>
            </>
          )}
          {active === 'sat' && (
            <>
              <div className="am-row am-c" style={{ gap: 10, marginTop: 12 }}>
                <AmToggle on={state.satOn} onClick={() => patch({ satOn: !state.satOn })} kind="m" ariaLabel="Saturator ein/aus">
                  {state.satOn ? 'ON' : 'OFF'}
                </AmToggle>
                <AmLed on={state.satOn} color={state.satOn ? 'ok' : 'lock'} size="s" label="Saturator" />
              </div>
              <div className="am-knobs" style={{ marginTop: 10 }}>
                <AmKnob size="s" value={state.drive} min={0} max={1} def={0} unit="pct" label="Drive" title="Sättigung (tanh, oversampled)" onChange={(v) => patch({ drive: v })} disabled={!state.satOn} />
              </div>
            </>
          )}
          {active === 'comp' && (
            <>
              <div className="am-row am-c" style={{ gap: 10, marginTop: 12 }}>
                <AmToggle on={state.compOn} onClick={() => patch({ compOn: !state.compOn })} kind="m" ariaLabel="Kompressor ein/aus">
                  {state.compOn ? 'ON' : 'OFF'}
                </AmToggle>
                <AmLed on={state.compOn} color={state.compOn ? 'ok' : 'lock'} size="s" label="Kompressor" />
              </div>
              <div className="am-knobs" style={{ marginTop: 10 }}>
                <AmKnob size="s" value={state.compThreshold} min={-60} max={0} def={-18} unit="db" label="Thresh" title="Threshold" onChange={(v) => patch({ compThreshold: v })} disabled={!state.compOn} />
                <AmKnob size="s" value={state.compRatio} min={1} max={20} def={3} unit="x" label="Ratio" title="Ratio" onChange={(v) => patch({ compRatio: v })} disabled={!state.compOn} />
                <AmKnob size="s" value={state.compMakeup} min={0} max={24} def={0} unit="db" label="Makeup" title="Makeup-Gain" onChange={(v) => patch({ compMakeup: v })} disabled={!state.compOn} />
              </div>
              <p className="am-hint" style={{ marginTop: 8 }}>
                Je Quelle, vor dem Pult; wirkt auf Main, PA und dein Abhören.
              </p>
            </>
          )}
          {active === 'lim' && (
            <>
              <div className="am-row am-c" style={{ gap: 10, marginTop: 12 }}>
                <AmToggle on={state.limOn} onClick={() => patch({ limOn: !state.limOn })} kind="m" ariaLabel="Limiter ein/aus">
                  {state.limOn ? 'ON' : 'OFF'}
                </AmToggle>
                <AmLed on={state.limOn} color={state.limOn ? 'ok' : 'lock'} size="s" label="Limiter" />
              </div>
              <div className="am-knobs" style={{ marginTop: 10 }}>
                <AmKnob size="s" value={state.limThreshold} min={-30} max={0} def={-6} unit="db" label="Thresh" title="Limiter-Threshold" onChange={(v) => patch({ limThreshold: v })} disabled={!state.limOn} />
                <AmKnob size="s" value={state.limRatio} min={1} max={40} def={20} unit="x" label="Ratio" title="Limiter-Ratio" onChange={(v) => patch({ limRatio: v })} disabled={!state.limOn} />
                <AmKnob size="s" value={state.limCeiling} min={MIN_LIMITER_CEILING_DB} max={0} def={DEFAULT_LIMITER_CEILING_DB} unit="db" label="Ceiling" title="Ausgangs-Obergrenze" onChange={(v) => patch({ limCeiling: v })} disabled={!state.limOn} />
              </div>
              <p className="am-hint" style={{ marginTop: 8 }}>
                Je Quelle, vor dem Pult; Ceiling hält hart. Den fertigen Main schützt masterMONK.
              </p>
            </>
          )}
        </div>
      </AmCard>
    </>
  );
});
