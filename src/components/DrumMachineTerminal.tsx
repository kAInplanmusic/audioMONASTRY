import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { random } from '../utils/random';
import { useSamples } from '../context/SampleContext';
import { DropTarget } from './DropTarget';
import { AudioSample } from '../data/samples';
import { usePluginState } from '../hooks/usePluginState';
import { audioEngine } from '../utils/audioEngine';
import { buildDrumSequence } from '../core/sampler/drumSequence';
import { readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { SampleModuleWrapper } from './SampleModuleWrapper';
import { DRUM_KITS } from '../data/drumKits';
import { useMIDI } from '../hooks/useMIDI';
import { useMidiClockOut } from '../hooks/useMidiClockOut';
import { drumNoteFor } from '../core/hardware/midiClockOut';
import { webRTCManager } from '../utils/WebRTCManager';
import { AmCard, AmKnob, AmSeg, AmToggle } from './am/amUi';
import { DrumBigView, type DrumPatternPreset } from './DrumBigView';
import { useBigView } from '../hooks/useBigView';
import {
  CAPTURE_DRUM_MERGE_EVENT,
  mergeCaptureDrumHits,
  type CaptureDrumMergeDetail,
} from '../core/capture/captureDrumPatterns';
import { ALL_TRACKS, type TrackType } from '../types';

/**
 * audioMONASTRY drumsamplerMONK – Rack-Modul (Vorlage uiübersichtapp, Zeile 06)
 * + echter 16-Step-Sequencer im TR-808-Farbschema.
 * ---------------------------------------------------------------
 * - Instrument-Pad wählen → dessen 16 Steps im TR-8S-Layout editieren
 * - Steps triggern beim globalen Transport (isPlaying/currentStep)
 * - Akzente: Downbeats (1/5/9/13) mit voller Velocity, Rest 72 %
 * - Sample-Drop auf Step = One-Shot-Sample statt Kit-Sound
 * - Pattern-Presets (Four/Offbeat/Fill/Random), Clear, Persistenz
 * - IDEA-2026-10-07-A-F1: Pads und gespielte Steps gehen ins Capture-Log;
 *   per Capture übernommene Takte erscheinen sofort in dieser Pattern-Ansicht
 *   (Drum-Spuren) bzw. in der Kanal-Pattern-Anzeige (Engine-Kanäle 1–8).
 */

/** TR-808: Step-Tasten in vier Farbgruppen (rot, orange, gelb, weiß). */
const TR808_STEP_COLORS = ['#ff4a2a', '#ff9524', '#ffd43b', '#efe8d8'] as const;

const TYPE_COLORS: Record<string, string> = {
  kick: '#f97316',
  snare: '#fbbf24',
  clap: '#f43f5e',
  hat: '#22d3ee',
  tom: '#a78bfa',
  perc: '#34d399',
};

interface DrumPlayOptionsRaw { swing?: unknown; flam?: unknown; roll?: unknown; bank?: unknown; chain?: unknown; stepCount?: unknown }
interface DrumPlayOptions { swing: number; flam: boolean; roll: boolean; bank: 'A' | 'B'; chain: boolean; stepCount: 16 | 32 }

/** Spieloptionen aus dem Session-Stand; Reihenfolge = Schreibreihenfolge. */
function normalizeDrumPlayOptions(raw: DrumPlayOptionsRaw | null | undefined): DrumPlayOptions {
  const r = raw ?? {};
  const swing = typeof r.swing === 'number' && Number.isFinite(r.swing) ? Math.min(1, Math.max(0, r.swing)) : 0;
  return {
    swing,
    flam: r.flam === true,
    roll: r.roll === true,
    bank: r.bank === 'B' ? 'B' : 'A',
    chain: r.chain === true,
    stepCount: r.stepCount === 32 ? 32 : 16,
  };
}

interface DrumMachineProps {
  isPlaying?: boolean;
  currentStep?: number;
  bpm?: number;
}

export const DrumMachineTerminal: React.FC<DrumMachineProps> = React.memo(({ isPlaying = false, bpm = 128 }) => {
  const { addSample, pendingSample, setPendingSample, takeoverRequest, clearTakeoverRequest } = useSamples();
  const { lockStatus } = usePluginState('drumsampler', 'PRO');
  const lockedByOther = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;

  // Persistenz einmalig beim ersten Rendern laden – keine setState-Aufrufe im Effect.
  const [loadedDrumState] = useState(() => {
    try {
      const parsed = readPluginSettings<{ kit?: string; patterns?: Record<string, boolean[]>; stepSamples?: Record<string, Record<number, AudioSample>> } & DrumPlayOptionsRaw>('drumsampler', { legacyKey: 'drum-state' });
      if (parsed) {
        const kit = parsed.kit && DRUM_KITS.some((k) => k.id === parsed.kit) ? parsed.kit : 'tr-808';
        const kitDef = DRUM_KITS.find((k) => k.id === kit) ?? DRUM_KITS[0];
        return {
          kit,
          soundId: kitDef?.sounds[0]?.id ?? '',
          patterns: parsed.patterns ?? {},
          stepSamples: parsed.stepSamples ?? {},
          play: normalizeDrumPlayOptions(parsed),
          hasSwing: typeof parsed.swing === 'number',
        };
      }
    } catch { /* ignore */ }
    return { kit: 'tr-808', soundId: DRUM_KITS[0]?.sounds[0]?.id ?? '', patterns: {}, stepSamples: {}, play: normalizeDrumPlayOptions(null), hasSwing: false };
  });
  const [activeKit, setActiveKit] = useState(loadedDrumState.kit);
  const [selectedSoundId, setSelectedSoundId] = useState<string>(loadedDrumState.soundId);
  const [patterns, setPatterns] = useState<Record<string, boolean[]>>(loadedDrumState.patterns);
  const [stepSamples, setStepSamples] = useState<Record<string, Record<number, AudioSample>>>(loadedDrumState.stepSamples);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [currentStep, setCurrentStep] = useState(-1);
  // NEW-MONK-1: 16/32 Steps, Pattern-Bank A/B + Chain, Flam/Roll, Swing.
  // H1-Rest: Teil des Session-Stands (der nächste Halter startet damit).
  const [stepCount, setStepCount] = useState<16 | 32>(loadedDrumState.play.stepCount);
  const [bank, setBank] = useState<'A' | 'B'>(loadedDrumState.play.bank);
  const [chain, setChain] = useState(loadedDrumState.play.chain);
  const [flam, setFlam] = useState(loadedDrumState.play.flam);
  const [roll, setRoll] = useState(loadedDrumState.play.roll);
  const [swing, setSwing] = useState(loadedDrumState.play.swing);
  const swingRef = useRef(swing);
  swingRef.current = swing;
  const lastStepRef = useRef(-1);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // NEW-MONK-1: MIDI-Out/Clock an externe Hardware (24 PPQN + Note-Out).
  const { outputs } = useMIDI();
  const midiOut = useMidiClockOut(outputs);

  // Schritte des eigenen Musters, gemeldet vom Audio-Thread (absolute 16tel).
  useEffect(() => audioEngine.drums.onStep(setCurrentStep), []);

  const activeDrumKit = DRUM_KITS.find((k) => k.id === activeKit) ?? DRUM_KITS[0];
  const selectedSound = activeDrumKit.sounds.find((s) => s.id === selectedSoundId) ?? activeDrumKit.sounds[0];
  const emptyPattern = useCallback(() => Array(stepCount).fill(false), [stepCount]);
  const patternKey = useCallback((soundId: string) => `${bank}:${activeKit}:${soundId}`, [activeKit, bank]);
  const selectedPattern = patterns[patternKey(selectedSound?.id ?? '')] ?? emptyPattern();
  const selectedSamples = stepSamples[patternKey(selectedSound?.id ?? '')] ?? {};

  // Geladenes Kit genau einmal an die Engine pushen (Side-Effekt, kein setState).
  const didInitKitRef = useRef(false);
  useEffect(() => {
    if (didInitKitRef.current) return;
    didInitKitRef.current = true;
    audioEngine.setDrumKit(activeKit);
    if (loadedDrumState.hasSwing) audioEngine.setSwing(swingRef.current);
  }, [activeKit, loadedDrumState.hasSwing]);

  // H1: offenes Terminal folgt dem Session-Stand (Undo/Redo, Delegation,
  // anderer Halter). Kit-Wechsel geht an die Engine; Muster und Step-Samples
  // liest der Step-Loop aus dem Zustand. Kein Zurückschreiben (kein Echo).
  const appliedRef = useRef<string | null>(null);
  const activeKitRef = useRef(activeKit);
  activeKitRef.current = activeKit;
  useLivePluginSettings<{ kit?: unknown; patterns?: unknown; stepSamples?: unknown } & DrumPlayOptionsRaw>('drumsampler', (s) => {
    const kit = typeof s.kit === 'string' && DRUM_KITS.some((k) => k.id === s.kit) ? s.kit : activeKitRef.current;
    const nextPatterns = s.patterns && typeof s.patterns === 'object' && !Array.isArray(s.patterns) ? s.patterns as Record<string, boolean[]> : {};
    const nextSamples = s.stepSamples && typeof s.stepSamples === 'object' && !Array.isArray(s.stepSamples) ? s.stepSamples as Record<string, Record<number, AudioSample>> : {};
    const play = normalizeDrumPlayOptions(s);
    appliedRef.current = JSON.stringify({ kit, patterns: nextPatterns, stepSamples: nextSamples, ...play });
    if (play.swing !== swingRef.current) audioEngine.setSwing(play.swing);
    setSwing(play.swing); setFlam(play.flam); setRoll(play.roll);
    setBank(play.bank); setChain(play.chain); setStepCount(play.stepCount);
    if (kit !== activeKitRef.current) {
      setActiveKit(kit);
      audioEngine.setDrumKit(kit);
      const def = DRUM_KITS.find((k) => k.id === kit);
      setSelectedSoundId((cur) => (def?.sounds.some((x) => x.id === cur) ? cur : def?.sounds[0]?.id ?? ''));
    }
    setPatterns(nextPatterns);
    setStepSamples(nextSamples);
  });

  // Persistenz speichern.
  useEffect(() => {
    // NOSONAR: lokaler, JSON-serialisierter App-State; wird nicht als HTML gerendert
    // Beständige Plugins: Stand an die Session (der nächste Halter startet damit).
    const settings = { kit: activeKit, patterns, stepSamples, swing, flam, roll, bank, chain, stepCount };
    if (JSON.stringify(settings) === appliedRef.current) return;
    appliedRef.current = null;
    writePluginSettings('drumsampler', settings);
  }, [activeKit, patterns, stepSamples, swing, flam, roll, bank, chain, stepCount]);

  // MOA-Kommando: sichtbare Zufalls-Patterns für das aktive Kit.
  useEffect(() => {
    const onRandom = () => {
      setPatterns((prev) => {
        const next = { ...prev };
        for (const sound of activeDrumKit.sounds) {
          next[patternKey(sound.id)] = Array.from({ length: stepCount }, () => random() < 0.5);
        }
        return next;
      });
    };
    window.addEventListener('monk:drum-pattern-random', onRandom);
    return () => window.removeEventListener('monk:drum-pattern-random', onRandom);
  }, [activeDrumKit, patternKey, stepCount]);

  // IDEA-2026-10-07-A-F1: Capture-Übernahme (vom Halter in CaptureControl
  // bestätigt) in die aktuelle Bank – gemeinsame Quelle mit der Pattern-Ansicht.
  useEffect(() => {
    const onMerge = (ev: Event) => {
      const detail = (ev as CustomEvent<CaptureDrumMergeDetail>).detail;
      if (!detail || lockedByOther || !Array.isArray(detail.hits)) return;
      detail.handled = true;
      detail.bank = bank;
      setPatterns((prev) => mergeCaptureDrumHits(prev, detail.hits, bank, stepCount).patterns);
    };
    window.addEventListener(CAPTURE_DRUM_MERGE_EVENT, onMerge);
    return () => window.removeEventListener(CAPTURE_DRUM_MERGE_EVENT, onMerge);
  }, [bank, stepCount, lockedByOther]);

  // IDEA-2026-10-07-A-F1: Engine-Kanal-Patterns (Ziel der Capture-Übernahme
  // für Kanal-Pads/Noten) – nur Anzeige, Quelle ist der Engine-Sequencer.
  const [enginePatterns, setEnginePatterns] = useState<Record<TrackType, boolean[]> | null>(
    () => audioEngine.getSequencerPatterns?.() ?? null,
  );
  useEffect(() => audioEngine.addPatternListener?.(() => setEnginePatterns(audioEngine.getSequencerPatterns())), []);
  const engineRows = useMemo(
    () => (enginePatterns ? ALL_TRACKS.filter((t) => enginePatterns[t]?.some(Boolean)) : []),
    [enginePatterns],
  );

  const handleKitChange = useCallback((kitId: string) => {
    setActiveKit(kitId);
    audioEngine.setDrumKit(kitId);
    const kit = DRUM_KITS.find((k) => k.id === kitId);
    setSelectedSoundId(kit?.sounds[0]?.id ?? '');
  }, []);

  // Der Ton läuft im Audio-Takt (`DrumHost`); hier hängen nur Aufnahmeprotokoll, MIDI-Ausgang und Anzeige am Schritt.
  const sequence = useMemo(() => buildDrumSequence({ kit: activeKit, patterns, stepSamples, bank, chain, stepCount, flam, roll }),
    [activeKit, patterns, stepSamples, bank, chain, stepCount, flam, roll]);
  useEffect(() => { audioEngine.drums.set(lockedByOther ? null : sequence); }, [sequence, lockedByOther]);
  useEffect(() => () => audioEngine.drums.set(null), []);

  useEffect(() => {
    if (!isPlaying) {
      lastStepRef.current = currentStep; // der alte Schritt zählt beim nächsten Start nicht noch einmal
      midiOut.clockOut.stop();
      return;
    }
    if (currentStep < 0 || currentStep === lastStepRef.current) return;
    lastStepRef.current = currentStep;
    // NEW-MONK-1: Noten dieses Steps für die Hardware (GM-Percussion).
    const midiNotes = sequence.steps[currentStep % sequence.steps.length].map((hit) => {
      audioEngine.recordDrumCapture(activeKit, hit.soundId, hit.accent, 'drum-step');
      return { note: drumNoteFor(hit.soundId, activeDrumKit.sounds.find((s) => s.id === hit.soundId)?.type ?? 'kick'), velocity: hit.accent };
    });
    // Hardware-Sync: Clock (6 Pulse/Step) + Note-Out am selben Step-Raster.
    const now = performance.now();
    midiOut.clockOut.setBpm(bpm);
    if (!midiOut.clockOut.isRunning()) midiOut.clockOut.start(currentStep % 16, now);
    midiOut.clockOut.emitStep({ notes: midiNotes, timestampMs: now, bpm });
  }, [isPlaying, currentStep, sequence, activeKit, activeDrumKit, bpm, midiOut.clockOut]);

  const flash = (id: string) => {
    setFlashId(id);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashId(null), 160);
  };

  const handlePad = (s: { id: string }) => {
    if (lockedByOther) return;
    setSelectedSoundId(s.id);
    flash(s.id);
    // IDEA-2026-10-07-A-F1: Pad-Schlag ins Capture-Log.
    void audioEngine.triggerDrumSound(activeDrumKit.id, s.id, 1, 'drum-pad');
  };

  const toggleStep = (step: number) => {
    if (lockedByOther) return;
    const key = patternKey(selectedSound?.id ?? '');
    setPatterns((prev) => {
      const arr = prev[key] ? [...prev[key]] : emptyPattern();
      arr[step] = !arr[step];
      return { ...prev, [key]: arr };
    });
  };

  const handleSampleDrop = useCallback((sample: AudioSample, step: number) => {
    if (lockedByOther) return;
    const key = patternKey(selectedSound?.id ?? '');
    setStepSamples((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), [step]: sample } }));
    setPatterns((prev) => {
      const arr = prev[key] ? [...prev[key]] : emptyPattern();
      arr[step] = true;
      return { ...prev, [key]: arr };
    });
  }, [lockedByOther, patternKey, selectedSound, emptyPattern]);

  // Einheitliche Action-Menu-Übernahme: Sample auf den nächsten freien Step
  // des gewählten Sounds legen (bestehender One-Shot-Drop-Pfad).
  useEffect(() => {
    if (!takeoverRequest || takeoverRequest.pluginId !== 'drum') return;
    const key = patternKey(selectedSound?.id ?? '');
    const arr = patterns[key] ?? emptyPattern();
    const step = arr.findIndex((on) => !on);
    // Asynchron anwenden: kein synchroner setState-Aufruf im Effect-Body.
    if (step >= 0) void Promise.resolve().then(() => handleSampleDrop(takeoverRequest.sample, step));
    clearTakeoverRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takeoverRequest]);

  const clearSelected = () => {
    const key = patternKey(selectedSound?.id ?? '');
    setPatterns((prev) => ({ ...prev, [key]: emptyPattern() }));
    setStepSamples((prev) => ({ ...prev, [key]: {} }));
  };

  const applyPatternPreset = (preset: DrumPatternPreset) => {
    const arr = emptyPattern();
    const total = stepCount;
    if (preset === 'FOUR') { for (let i = 0; i < total; i += 4) arr[i] = true; }
    if (preset === 'OFF') { for (let i = 2; i < total; i += 4) arr[i] = true; }
    if (preset === 'FILL') arr.fill(true);
    if (preset === 'RANDOM') { for (let i = 0; i < total; i++) arr[i] = random() < 0.4; }
    const key = patternKey(selectedSound?.id ?? '');
    setPatterns((prev) => ({ ...prev, [key]: arr }));
  };

  const pressStep = (i: number) => {
    // Touch-Fallback: armiertes Sample hat Vorrang vor Step-Toggle.
    if (pendingSample) {
      handleSampleDrop(pendingSample, i);
      setPendingSample(null);
    } else {
      toggleStep(i);
    }
  };
  const changeSwing = (v: number) => { const n = Math.round(v * 100) / 100; setSwing(n); audioEngine.setSwing(n); };
  const bigOpen = useBigView().current === 'drumsampler';

  const activeSteps = useMemo(() => selectedPattern.filter(Boolean).length, [selectedPattern]);

  const stepNow = Math.max(0, currentStep) % stepCount;
  const tune = selectedSound?.freqStart ?? selectedSound?.freq;

  return (
    <div className={`am-rackrow am-c-ui ${lockedByOther ? 'am-c-locked' : ''}`}>


      {bigOpen && selectedSound && (
        <DrumBigView kit={activeDrumKit} onKit={handleKitChange} selectedId={selectedSound.id} hitId={flashId} onPad={handlePad}
          pattern={selectedPattern} samples={selectedSamples} stepCount={stepCount} onStepCount={setStepCount} stepNow={isPlaying ? stepNow : -1} onStep={pressStep}
          onPreset={applyPatternPreset} onClear={clearSelected} bank={bank} onBank={setBank} chain={chain} onChain={() => setChain(!chain)}
          flam={flam} onFlam={() => setFlam(!flam)} roll={roll} onRoll={() => setRoll(!roll)} swing={swing} onSwing={changeSwing}
          bpm={bpm} isPlaying={isPlaying} disabled={lockedByOther} typeColors={TYPE_COLORS} stepColors={TR808_STEP_COLORS} />
      )}

      {/* Kit-/Modell-Auswahl (TR-808, TR-909, …) + Sample-Suche + MIDI-Out */}
      <AmCard title="Kit" style={{ width: 236 }} right={<span className="am-vb">{activeDrumKit.origin} · {activeDrumKit.year}</span>}>
        <select className="am-sel" aria-label="Drum-Kit (Modell)" value={activeKit} disabled={lockedByOther}
          onChange={(e) => handleKitChange(e.target.value)}>
          {DRUM_KITS.map((kit) => <option key={kit.id} value={kit.id}>{kit.name}</option>)}
        </select>
        <SampleModuleWrapper onSelect={addSample} />
        <div className="am-c-row">
          {/* NEW-MONK-1: MIDI-Out/Clock an externe Hardware (24 PPQN). */}
          <AmToggle on={midiOut.enabled} kind="m" onClick={() => midiOut.setEnabled(!midiOut.enabled)}
            disabled={lockedByOther || !midiOut.connected}
            title={midiOut.connected ? 'MIDI-Clock (24 PPQN) + Note-Out an Hardware senden' : 'Kein MIDI-Ausgang gefunden'}>
            MIDI OUT {midiOut.enabled ? 'ON' : 'OFF'}
          </AmToggle>
          {midiOut.ports.length > 1 && (
            <select
              className="am-sel am-c-grow"
              value={midiOut.portId}
              onChange={(e) => midiOut.selectPort(e.target.value)}
              disabled={lockedByOther}
              title="MIDI-Ausgabeport"
              aria-label="MIDI-Ausgabeport"
            >
              <option value="">AUTO</option>
              {midiOut.ports.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          )}
        </div>
      </AmCard>

      {/* Instrument-Spuren als farbige Kacheln (wählen = Step-Spur editieren) */}
      <AmCard title={`Instrumente · ${activeDrumKit.name}`} style={{ flex: 1, minWidth: 420 }}
        right={<span className="am-c-stat">{activeDrumKit.sounds.length} SOUNDS</span>}>
        <div className="am-c-tiles">
          {activeDrumKit.sounds.map((s) => {
            const color = TYPE_COLORS[s.type] ?? '#34d399';
            const selected = selectedSound?.id === s.id;
            const padPattern = patterns[patternKey(s.id)] ?? emptyPattern();
            const stepsCount = padPattern.filter(Boolean).length;
            return (
              <button type="button"
                key={s.id}
                onClick={() => handlePad(s)}
                disabled={lockedByOther}
                aria-pressed={selected}
                title={`${s.name} (${s.type}) – Steps: ${stepsCount}/${stepCount}`}
                className={`am-c-tile ${selected ? 'am-c-sel' : ''} ${flashId === s.id ? 'am-hit' : ''}`}
                style={{ ['--pc' as string]: color }}
              >
                <b>{s.name}</b>
                <small>{s.type} · {stepsCount}/{stepCount}</small>
              </button>
            );
          })}
        </div>
      </AmCard>

      {/* Gewählter Sound: Kit-Werte (fest, aus dem Modell) + Groove */}
      <AmCard title={selectedSound ? selectedSound.name : 'Sound'} style={{ width: 236 }}
        right={<span className="am-c-stat" data-live-value="transport">{isPlaying ? `RUN ${stepNow + 1}/${stepCount}` : `STOP · ${bpm}`}</span>}>
        <div className="am-c-kv" title="Werte des Original-Modells (Kit-Preset)">
          <div><b>{tune !== undefined ? `${Math.round(tune)}` : '–'}</b><span>Tune Hz</span></div>
          <div><b>{selectedSound?.decay !== undefined ? `${Math.round(selectedSound.decay * 1000)}` : '–'}</b><span>Decay ms</span></div>
          <div><b>{selectedSound?.noiseFilter !== undefined ? `${(selectedSound.noiseFilter / 1000).toFixed(1)}k` : '–'}</b><span>Filter</span></div>
        </div>
        <div className="am-c-row" style={{ flexWrap: 'nowrap' }}>
          <AmKnob size="s" value={swing} min={0} max={1} def={0} unit="pct" label="Swing" title="Swing (systemweit)"
            onChange={changeSwing} />
          <AmToggle on={flam} kind="m" disabled={lockedByOther} onClick={() => setFlam(!flam)} title="Flam: zweiter Schlag nach 30 ms">FLAM</AmToggle>
          <AmToggle on={roll} kind="m" disabled={lockedByOther} onClick={() => setRoll(!roll)} title="Roll: zwei Nachschläge">ROLL</AmToggle>
        </div>
      </AmCard>

      {/* 16-Step-Raster im TR-808-Farbschema (Steps 1–4 rot, 5–8 orange, 9–12 gelb, 13–16 weiß) */}
      <AmCard title={`Step-Sequenzer · ${selectedSound?.name ?? ''}`} style={{ flexBasis: '100%' }}
        right={<span className="am-c-stat">{activeSteps}/{stepCount} STEPS · DOWNBEAT = AKZENT · SAMPLE AUF STEP = ONE-SHOT</span>}>
        <div className="am-c-row">
          {(['FOUR', 'OFF', 'FILL', 'RANDOM'] as const).map((p) => (
            <button type="button" key={p} className="am-tg" onClick={() => applyPatternPreset(p)} disabled={lockedByOther}>{p}</button>
          ))}
          <button type="button" className="am-tg am-m" onClick={clearSelected} disabled={lockedByOther} title="Spur leeren">CLEAR</button>
          <span className="am-lbl" style={{ marginLeft: 6 }}>Bank</span>
          <AmSeg<'A' | 'B'> label="Pattern-Bank" value={bank} onChange={setBank} disabled={lockedByOther} options={[['A', 'A'], ['B', 'B']]} />
          <AmToggle on={chain} disabled={lockedByOther} onClick={() => setChain(!chain)} title="A → B im Wechsel spielen">CHAIN</AmToggle>
          <AmSeg label="Steps" value={String(stepCount) as '16' | '32'} disabled={lockedByOther}
            onChange={(v) => setStepCount(v === '32' ? 32 : 16)} options={[['16', '16'], ['32', '32']]} />
        </div>
        <div className="am-c-drumseq am-c-st">
          {[...Array(stepCount)].map((_, i) => {
            const isOn = selectedPattern[i] ?? false;
            const sample = selectedSamples[i];
            const isCurrent = isPlaying && stepNow === i;
            return (
              <DropTarget
                key={i}
                onDrop={(sample) => handleSampleDrop(sample, i)}
                className="am-c-dstep"
              >
                <button type="button"
                  onClick={() => pressStep(i)}
                  disabled={lockedByOther}
                  className={`am-stp ${isOn ? 'am-v2' : ''} ${isCurrent ? 'am-ph' : ''}`}
                  style={{ ['--c' as string]: TR808_STEP_COLORS[Math.floor((i % 16) / 4)] }}
                  title={sample ? `Step ${i + 1}: ${sample.name}` : `Step ${i + 1}`}
                  aria-label={sample ? `Step ${i + 1}, ${sample.name}` : `Step ${i + 1}`}
                  aria-pressed={isOn}
                >
                  {sample && <i />}
                  {sample ? sample.name.slice(0, 6) : `${i + 1}`}
                </button>
              </DropTarget>
            );
          })}
        </div>
      </AmCard>

      {/* IDEA-2026-10-07-A-F1: Engine-Kanal-Patterns (u. a. per Capture übernommen), nur Anzeige */}
      {engineRows.length > 0 && enginePatterns && (
        <AmCard title="Kanal-Pattern · Engine" style={{ flexBasis: '100%' }}
          right={<span className="am-c-stat">NUR ANZEIGE · CAPTURE-ÜBERNAHME KANAL 1–8</span>}>
          <div className="am-c-engpat" role="table" aria-label="Kanal-Pattern der Engine">
            {engineRows.map((t) => (
              <div key={t} role="row" className="am-c-row" style={{ flexWrap: 'nowrap', gap: 2 }}>
                <span role="rowheader" className="am-lbl" style={{ width: 36 }}>K{t.replace('channel', '')}</span>
                {enginePatterns[t].map((on, i) => (
                  <span key={i} role="cell" aria-label={`Kanal ${t.replace('channel', '')}, Step ${i + 1}: ${on ? 'an' : 'aus'}`}
                    className={`am-stp ${on ? 'am-v2' : ''}`}
                    style={{ ['--c' as string]: TR808_STEP_COLORS[Math.floor((i % 16) / 4)], minWidth: 10, height: 12, padding: 0 }} />
                ))}
              </div>
            ))}
          </div>
        </AmCard>
      )}
    </div>
  );
});
