/**
 * dropMONK · Rack-Modul (Vorlage public/uidesign/uiübersichtapp, Zeile 02)
 * =======================================================================
 * Eine Zeile: links Kategorien · Mitte 2×8 Pads + Verlauf des gewählten Pads
 * (Parameter-Kurven des Drop-Profils) + KI-Eingabe · rechts Trigger/Modus.
 * Oben die Vorschläge für den DJ (DropProposals). Die Logik bleibt im DropContext;
 * jeder Drop geht als Vorschlag an den DJ, nichts spielt von hier aus auf Main.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { isPluginSettingsHolder } from '../utils/pluginSettings';
import { useDropContext, DropProvider } from '../context/DropContext';
import type { DropMode } from '../context/DropContext';
import { DROP_PROFILES } from '../core/drop';
import type { DropProfile } from '../core/drop';
import { AmCard, AmSeg, AmToggle } from './am/amUi';
import { AiRoleBadge, useAiFunctionAvailability } from '../hooks/useAiRoleStatus';
import { easeCurve } from '../core/drop/dropRender';
import { previewDrop } from '../utils/dropPlayer';
import { audioEngine } from '../utils/audioEngine';
import { useDjHandoff } from '../utils/djHandoffClient';
import { DropProposals } from './DropProposals';
import { DropBigView } from './DropBigView';
import { useBigView } from '../hooks/useBigView';
import { usePluginState } from '../hooks/usePluginState';
import { webRTCManager } from '../utils/WebRTCManager';
import { AiChatPanel } from './drop/AiChatPanel';
import { DropPresetBrowser } from './drop/DropPresetBrowser';
import { QuantizationControl } from './drop/QuantizationControl';
import { PadParamControls } from './drop/PadParamControls';
import { useMIDI } from '../hooks/useMIDI';
import { pushAction } from '../core/hardware/pushMap';

type PadCat = 'all' | 'buildup' | 'breakdown' | 'transition' | 'fill' | 'tops' | 'ai';

const CATS: readonly (readonly [PadCat, string])[] = [
  ['all', 'Alle'],
  ['buildup', 'Buildups'],
  ['breakdown', 'Breakdowns'],
  ['transition', 'Übergänge'],
  ['fill', 'Fills'],
  ['tops', 'Tops'],
  ['ai', 'KI & Presets'],
];

const MODES: readonly (readonly [DropMode, string])[] = [
  ['live', 'Live'],
  ['generator', 'Pad'],
  ['dj_transition', 'Übergang'],
];
const FADE_BARS = [4, 8, 16, 32];
const AI_SUGGESTIONS = ['Energy', 'Ambient', 'Techno', 'Sidechain', 'Breakdown', 'Cymbal'];
const PAD_COUNT = 16;
const padColor = (i: number) => `hsl(${(i * 47 + 330) % 360} 75% 60%)`;
const CURVE_COLORS = ['var(--c)', '#4cc9f0', '#ffb703', '#a3e635', '#e879f9'];

interface Pad {
  key: string;
  label: string;
  profile: DropProfile;
  presetId?: string;
}

/** Verlauf je Parameter (0..1 über die Drop-Dauer) als SVG-Pfad. */
function envelopePaths(p: DropProfile, w: number, h: number): string[] {
  const seq = p.parameterSequence ?? [];
  const total = Math.max(p.dropDuration || 0, ...seq.map((s) => (s.delay ?? 0) + s.duration), 1);
  const y = (v: number) => (h - Math.max(0, Math.min(1, v)) * h).toFixed(1);
  return seq.map((s) => {
    const x0 = ((s.delay ?? 0) / total) * w;
    const span = (s.duration / total) * w;
    const parts = [`M0 ${y(s.startValue)}`, `L${x0.toFixed(1)} ${y(s.startValue)}`];
    for (let k = 1; k <= 24; k += 1) {
      const t = k / 24;
      parts.push(`L${(x0 + t * span).toFixed(1)} ${y(s.startValue + (s.endValue - s.startValue) * easeCurve(s.curve, t))}`);
    }
    parts.push(`L${w} ${y(s.endValue)}`);
    return parts.join(' ');
  });
}

const DropTerminalContent = React.memo(function DropTerminalContent() {
  const aiAvail = useAiFunctionAvailability('dropAudio');
  const {
    mode, setMode,
    selectedProfile, selectProfile,
    aiSuggestions, presets, favorites,
    padPlan, submitDrop, submitCrossfade, dropStatus,
    generateDrop, loadPreset, toggleFavorite, chatHistory,
    audioDrops, audioDropBusy, audioDropStatus, generateAudioDrop,
    quantization, setQuantization,
    padParameters, setPadParameter,
    loop, setLoop,
    savePreset,
  } = useDropContext();

  // Save-Dialog State
  const [showSaveDialog, setShowSaveDialog] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');

  const [cat, setCat] = useState<PadCat>('all');
  const [selectedPadCat, setSelectedPadCat] = useState<PadCat>('all');
  const [selectedPadIdx, setSelectedPadIdx] = useState(0);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  useEffect(()=>{
    const select=(event:Event)=>{
      if (!isPluginSettingsHolder('drop')) return;
      const wanted=String((event as CustomEvent).detail?.preset ?? '').trim().toLowerCase();
      if (!wanted) return;
      const profile=DROP_PROFILES.find(item=>item.id.toLowerCase()===wanted)
        ?? DROP_PROFILES.find(item=>item.name.toLowerCase().includes(wanted));
      if (profile) selectProfile(profile);
    };
    window.addEventListener('monk:drop-pattern',select);
    return ()=>window.removeEventListener('monk:drop-pattern',select);
  },[selectProfile]);
  // Übergang: beide Titel liegen auf dem Pult des DJ.
  const midi = useMIDI();
  const pushOn = midi.detected.some((d) => d.profile === 'PUSH2');
  const desk = useDjHandoff().desk;
  const deskTitles = desk?.titles ?? [];
  const bpm = desk?.bpm && desk.bpm > 0 ? desk.bpm : 120;
  const [live, setLive] = useState<PerformanceState>(emptyPerformance);
  const [beat, setBeat] = useState(0);
  const [motion, setMotion] = useState<Motion>({ samples: [0, 0, 0, 0, 0, 0, 0, 0], loop: true });
  const [recording, setRecording] = useState(false);
  const targets = [
    { key: 'cutoff', min: 0.2, max: 0.95, curve: 'exp' as const },
    { key: 'reverb', min: 0, max: 0.6, curve: 'linear' as const },
    { key: 'drive', min: 0, max: 0.8, curve: 'linear' as const },
    { key: 'level', min: 0.4, max: 1, curve: 'linear' as const },
  ];
  const [fade, setFade] = useState({ from: '', to: '', bars: 8 });
  const fadeFrom = deskTitles.find((t) => String(t.channel) === fade.from), fadeTo = deskTitles.find((t) => String(t.channel) === fade.to);
  const [sending, setSending] = useState(false);
  const [padError, setPadError] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  // Erweitert (eingeklappt): Chat-Verlauf und Preset-Verwaltung. Nur gerendert, wenn aufgeklappt.
  const [moreOpen, setMoreOpen] = useState(false);

  const allPads = useMemo<Pad[]>(() => {
    const base = DROP_PROFILES.map((p) => ({ key: p.id, label: p.name, profile: p }));
    const ai = aiSuggestions.map((p) => ({ key: `ai-${p.id}`, label: p.name, profile: p as DropProfile }));
    const pre = presets.map((p) => ({ key: `preset-${p.id}`, label: p.name, profile: p.profile, presetId: p.id }));
    // DROP-P1-001: hoerbare KI-Drops (xl-turbo) – Audio liegt in der Bibliothek.
    const audio = audioDrops.map((p) => ({ key: `ai-audio-${p.id}`, label: `♪ ${p.name}`, profile: p as DropProfile }));
    return [...base, ...ai, ...audio, ...pre];
  }, [aiSuggestions, audioDrops, presets]);

  const padsFor = (c: PadCat): Pad[] => {
    switch (c) {
      case 'all': return allPads;
      case 'tops': return allPads.filter((p) => p.profile.tags?.includes('percussive'));
      case 'ai': return allPads.filter((p) => p.key.startsWith('ai-') || p.presetId);
      default: return allPads.filter((p) => p.profile.category === c);
    }
  };
  const pads = padsFor(cat).slice(0, PAD_COUNT);

  const hit = (pad: Pad) => {
    if (pad.presetId) void loadPreset(pad.presetId);
    setSelectedPresetId(pad.presetId ?? null);
    selectProfile(pad.profile);
    // Pad-Parameter-Steuerung auf das gewählte Pad ausrichten
    const cat = pad.profile.category as PadCat;
    setSelectedPadCat(cat);
    setSelectedPadIdx(pads.indexOf(pad));
  };

  const isLit = (pad: Pad) => selectedProfile?.id === pad.profile.id && (selectedPresetId ?? null) === (pad.presetId ?? null);
  const padKey = `${selectedPadCat}_${selectedPadIdx}`;
  const hearPad = async () => {
    if (!selectedProfile) return;
    try { await previewDrop(padPlan(selectedProfile, padKey)); setPadError(''); }
    catch (err) { setPadError((err as Error).message); }
  };
  const send = async (job: () => Promise<boolean>) => {
    if (sending) return;
    setSending(true);
    setPadError('');
    try { await job(); } catch (err) { setPadError((err as Error).message); } finally { setSending(false); }
  };

  const canSendPad = !!selectedProfile && !sending;
  const sendPad = () => { if (selectedProfile) void send(() => submitDrop(selectedProfile.name, `Pad${loop ? ' · Schleife' : ''}`, padPlan(selectedProfile, padKey))); };
  const canSendFade = !!fadeFrom && !!fadeTo && fadeFrom !== fadeTo && !sending;
  const sendFade = () => { if (fadeFrom && fadeTo) void send(() => submitCrossfade(fadeFrom, fadeTo, fade.bars)); };
  const valuesNow = () => ({
    length: padParameters[padKey]?.length ?? 1,
    from: fadeFrom ? fadeFrom.channel : 0,
    to: fadeTo ? fadeTo.channel : 0,
  });
  const saveLive = () => setLive((s) => saveSnapshot(s, s.selectedId ?? 1, selectedProfile?.name ?? `Slot ${s.selectedId ?? 1}`, { ...valuesNow(), ...applyMacro(valuesNow().length, targets) }));
  const clips = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({ id, name: live.snapshots.find((s) => s.id === id)?.name ?? `Clip ${id}` }));
  const cue = (intent: 'jump' | 'drop') => {
    const spec = djCue(intent, live.cycleBars);
    if (fadeFrom && fadeTo) void send(() => submitCrossfade(fadeFrom, fadeTo, spec.fadeBars));
    else if (selectedProfile) {
      const plan = padPlan(selectedProfile, padKey);
      const timed = plan.kind === 'pad' ? { ...plan, quantizeBeats: spec.quantizeBeats } : plan;
      void send(() => submitDrop(selectedProfile.name, spec.label, timed));
    }
    return spec;
  };
  const playClip = (id: number) => {
    setLive((s) => launchClip(s, { id, name: clips[id - 1]?.name ?? String(id), snapshotId: id }, beat));
    cue('drop');
  };
  const toggleRec = () => setRecording((on) => !on);
  const doJump = () => { setLive((s) => jumpTo({ ...s, selectedId: s.selectedId ?? 1 }, beat)); cue('jump'); };
  const doDrop = () => { setLive((s) => armDrop({ ...s, selectedId: s.selectedId ?? 1 }, beat)); cue('drop'); };
  const liveRef = React.useRef({ doJump, doDrop, saveLive, playClip, setLive });
  liveRef.current = { doJump, doDrop, saveLive, playClip, setLive };
  useEffect(() => {
    const onMidi = (event: Event) => {
      const detail = (event as CustomEvent<{ target: string; value: number }>).detail;
      if (!detail) return;
      const api = liveRef.current;
      if (detail.target === 'drop.jump') api.doJump();
      else if (detail.target === 'drop.drop') api.doDrop();
      else if (detail.target.startsWith('drop.clip.')) api.playClip(Number(detail.target.slice(10)) || 1);
      else if (detail.target === 'drop.length') setLive((s) => ({ ...s, cycleBars: detail.value > 0.75 ? 16 : detail.value > 0.5 ? 8 : detail.value > 0.25 ? 4 : 1 }));
    };
    window.addEventListener('monk:midi-drop', onMidi);
    return () => window.removeEventListener('monk:midi-drop', onMidi);
  }, []);
  useEffect(() => {
    const ev = midi.lastControlEvent;
    if (!pushOn || !ev || ev.messageType !== 'noteOn') return;
    const action = pushAction(ev.parameter, ev.value);
    if (!action) return;
    const api = liveRef.current;
    if (action.kind === 'clip') api.playClip(action.id);
    else if (action.kind === 'save') { api.setLive((s) => ({ ...s, selectedId: action.id })); api.saveLive(); }
    else if (action.kind === 'jump') api.doJump();
    else if (action.kind === 'drop') api.doDrop();
    else api.setLive((s) => ({ ...s, cycleBars: action.bars }));
  }, [midi.lastControlEvent, pushOn]);
  useEffect(() => {
    if (!recording) return;
    const span = live.cycleBars * 4;
    setMotion((m) => recordPoint(m, (beat % span) / span, valuesNow().length));
  }, [recording, beat, live.cycleBars]);
  useEffect(() => {
    if (!live.jump && !live.drop) return;
    const id = window.setInterval(() => setBeat((b) => b + 1), Math.round(60000 / bpm));
    return () => window.clearInterval(id);
  }, [live.jump, live.drop, bpm]);
  const sim = step(live, beat, valuesNow());
  if (sim.state !== live && (sim.fired || sim.state.jump !== live.jump || sim.state.drop !== live.drop)) {
    queueMicrotask(() => setLive(sim.state));
  }
  const slots = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({
    id,
    name: live.snapshots.find((s) => s.id === id)?.name ?? String(id),
    on: live.selectedId === id,
  }));
  const { lockStatus } = usePluginState('drop', 'PRO');
  const lockedByOther = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const bigOpen = useBigView().current === 'drop';

  const sendAi = async (text: string) => {
    if (!text.trim() || aiBusy) return;
    setAiBusy(true);
    try {
      await generateDrop(text);
      setInput('');
    } catch (err) {
      console.error('Chat error:', err);
    } finally {
      setAiBusy(false);
    }
  };

  const handleSave = async () => {
    if (!newPresetName.trim() || !selectedProfile) return;
    await savePreset(selectedProfile, newPresetName);
    setShowSaveDialog(false);
    setNewPresetName('');
  };

  const paths = selectedProfile ? envelopePaths(selectedProfile, 300, 60) : [];
  const isFav = !!selectedPresetId && favorites.some((f) => f.id === selectedPresetId);
  const lastAi = [...chatHistory].reverse().find((m) => m.sender === 'ai');

  return (
    <div className="am-rackrow am-a-drop">
      {bigOpen && (
        <DropBigView mode={mode} onMode={setMode} status={padError || dropStatus || (mode === 'live' ? (pushOn ? 'Push · ' : '') + djCue('drop', live.cycleBars).label : mode === 'generator' ? selectedProfile?.name ?? 'Pad wählen' : canSendFade ? '' : 'Zwei Titel wählen')}
          cats={CATS} cat={cat} onCat={(c) => setCat(c as PadCat)} pads={pads.map((x, i) => ({ key: x.key, label: x.label, color: padColor(i), on: isLit(x), hit: () => hit(x) }))}
          quant={quantization} onQuant={setQuantization} loop={loop} onLoop={() => setLoop(!loop)}
          length={padParameters[padKey]?.length ?? 1} onLength={(v) => setPadParameter(selectedPadCat, selectedPadIdx, 'length', v)}
          titles={deskTitles} fade={fade} fadeBars={FADE_BARS} onFade={(change) => setFade((f) => ({ ...f, ...change }))}
          onHear={() => void hearPad()} onHush={() => audioEngine.stopPreview()} canHear={!!selectedProfile}
          canSend={mode === 'live' ? true : mode === 'generator' ? canSendPad : canSendFade} sending={sending} onSend={mode === 'generator' ? sendPad : sendFade} disabled={lockedByOther}
          cycle={live.cycleBars} onCycle={(n) => setLive((s) => ({ ...s, cycleBars: n as PerformanceState['cycleBars'] }))}
          slots={slots} onSlot={(id) => setLive((s) => ({ ...s, selectedId: id }))} onSave={saveLive} onJump={doJump} onDrop={doDrop}
          jumpLeft={sim.jumpLeft} dropIn={sim.dropInBeats == null ? '' : `${Math.ceil(sim.dropInBeats / 4)} Takte`}
          clips={clips} onClip={playClip} recording={recording} onRecord={toggleRec}
          onMotion={() => setLive((s) => saveSnapshot(s, s.selectedId ?? 1, 'Motion', { motion: motionAt(motion, 0) }))} />
      )}
      <DropProposals />
      <AmCard title="Kategorie" style={{ width: 150 }}>
        <div className="am-list" role="listbox" aria-label="Drop-Kategorie">
          {CATS.map(([id, label]) => (
            <button key={id} type="button" role="option" aria-selected={cat === id} className={cat === id ? 'am-on' : ''} onClick={() => setCat(id)}>
              {label}<i>{padsFor(id).length}</i>
            </button>
          ))}
        </div>
      </AmCard>

      <AmCard
        title="Pads"
        style={{ flex: 1, minWidth: 560 }}
        right={(
          <span className="am-a-inline">
            {selectedPresetId ? (
              <AmToggle on={isFav} onClick={() => void toggleFavorite(selectedPresetId)} ariaLabel="Favorit" title="Preset als Favorit markieren">★</AmToggle>
            ) : null}
            <span className="am-vb">{selectedProfile ? selectedProfile.name : 'kein Pad gewählt'}</span>
          </span>
        )}
      >
        <div className="am-a-padrow">
          <div className="am-pads am-a-pads8" role="group" aria-label="Drop-Pads">
            {Array.from({ length: PAD_COUNT }, (_, i) => {
              const pad = pads[i];
              if (!pad) return <button key={`empty-${i}`} type="button" className="am-pad am-a-empty" disabled aria-label={`Pad ${i + 1} leer`} />;
              const on = isLit(pad);
              return (
                <button
                  key={pad.key}
                  type="button"
                  className={`am-pad ${on ? 'am-lit' : ''}`}
                  style={{ ['--pc' as string]: padColor(i) }}
                  title={`${pad.label} · ${pad.profile.description}`}
                  aria-pressed={on}
                  onClick={() => hit(pad)}
                >
                  {pad.label}
                </button>
              );
            })}
          </div>
          <div className="am-a-envcol">
            <svg className="am-a-env" viewBox="0 0 300 60" preserveAspectRatio="none" aria-label="Parameter-Verlauf des gewählten Pads">
              {[15, 30, 45].map((y) => <line key={y} x1="0" x2="300" y1={y} y2={y} className="am-a-grid" />)}
              {paths.map((d, i) => (
                <path key={i} d={d} fill="none" stroke={CURVE_COLORS[i % CURVE_COLORS.length]} strokeWidth="2" vectorEffect="non-scaling-stroke" />
              ))}
            </svg>
            {selectedProfile ? (
              <div className="am-a-meta am-mono">
                <span>Dauer {selectedProfile.dropDuration} ms</span>
                <span>Buildup {selectedProfile.buildupTime} ms</span>
                <span>Quant. {selectedProfile.quantization}</span>
                {selectedProfile.intensity !== undefined ? <span>Intensität {Math.round(selectedProfile.intensity * 100)} %</span> : null}
                {(selectedProfile.parameterSequence ?? []).map((s, i) => (
                  <span key={i} style={{ color: CURVE_COLORS[i % CURVE_COLORS.length] }}>{s.pluginId}·{s.parameterId}</span>
                ))}
              </div>
            ) : (
              <span className="am-hint">Pad wählen – der Verlauf der Parameter erscheint hier.</span>
            )}
          </div>
        </div>
        <div className="am-a-inline">
          <input
            className="am-libq"
            list="am-a-drop-sugg"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void sendAi(input); }}
            placeholder="KI: Drop beschreiben …"
            aria-label="Drop beschreiben"
            disabled={aiBusy}
          />
          <datalist id="am-a-drop-sugg">
            {AI_SUGGESTIONS.map((s) => <option key={s} value={s} />)}
          </datalist>
          <button type="button" className="am-btn" onClick={() => void sendAi(input)} disabled={!input.trim() || aiBusy}>
            {aiBusy ? 'KI …' : 'KI-Drop'}
          </button>
          <button
            type="button"
            className="am-btn"
            onClick={() => void generateAudioDrop(input)}
            disabled={!input.trim() || audioDropBusy || aiAvail.disabled}
            title={aiAvail.reason ?? "Hörbarer Drop/Loop mit ACE-Step XL Turbo (8 Schritte, RP3) im Tempo und in der Tonart des Projekts; landet still in der Bibliothek"}
          >
            {audioDropBusy ? 'Audio …' : 'KI-Audio'}
          </button>
          <AiRoleBadge availability={aiAvail} />
          <span className="am-hint am-a-ell" aria-live="polite">
            {audioDropStatus || (lastAi ? lastAi.text : 'Erzeugte Drops landen unter „KI & Presets".')}
          </span>
        </div>
      </AmCard>

      <AmCard title="Trigger" style={{ width: 240 }}>
        <AmSeg label="Drop-Modus" value={mode} options={MODES} onChange={setMode} />
        {mode === 'live' ? (
          <div className="am-a-inline">
            {[1, 2, 4, 8, 16].map((n) => <button key={n} type="button" className={live.cycleBars === n ? 'am-btn am-on' : 'am-btn'} onClick={() => setLive((s) => ({ ...s, cycleBars: n as PerformanceState['cycleBars'] }))}>{n}</button>)}
            <button type="button" className="am-btn" onClick={saveLive}>Speichern</button>
            <button type="button" className="am-btn" onClick={doJump}>Jump</button>
            <button type="button" className="am-btn am-pri" onClick={doDrop}>Drop</button>
          </div>
        ) : mode === 'generator' ? (
          <>
            <div className="am-a-inline">
              <QuantizationControl value={quantization} onChange={setQuantization} />
              <AmToggle on={loop} onClick={() => setLoop(!loop)} ariaLabel="Schleife" title="Das Pad läuft als Schleife, bis der DJ ■ drückt">LOOP</AmToggle>
            </div>
            <PadParamControls category={selectedPadCat} padIndex={selectedPadIdx} parameters={padParameters[padKey]} onChange={setPadParameter} />
            <div className="am-a-inline">
              <button type="button" className="am-btn" disabled={!selectedProfile} title="Nur auf deinem Gerät" onClick={() => void hearPad()}>▶ Vorhören</button>
              <button type="button" className="am-btn" onClick={() => audioEngine.stopPreview()}>■</button>
            </div>
            <button type="button" className="am-btn am-pri" disabled={!canSendPad} onClick={sendPad}>
              {sending ? '…' : 'Pad an den DJ'}
            </button>
          </>
        ) : (
          <>
            <div className="am-a-inline">
              {([['from', 'Von Titel', 'Von …'], ['to', 'Nach Titel', 'Nach …']] as const).map(([k, label, empty]) => (
                <select key={k} className="am-sel" aria-label={label} value={fade[k]} onChange={(e) => setFade((f) => ({ ...f, [k]: e.target.value }))}>
                  <option value="">{empty}</option>
                  {deskTitles.map((t) => <option key={t.channel} value={String(t.channel)}>{t.channel + 1} · {t.name}</option>)}
                </select>
              ))}
              <select className="am-sel" aria-label="Länge des Übergangs" value={fade.bars} onChange={(e) => setFade((f) => ({ ...f, bars: Number(e.target.value) }))}>
                {FADE_BARS.map((n) => <option key={n} value={n}>{n} Takte</option>)}
              </select>
            </div>
            <button type="button" className="am-btn am-pri" disabled={!canSendFade} onClick={sendFade}>
              {sending ? '…' : 'Übergang an den DJ'}
            </button>
            {deskTitles.length < 2 ? <span className="am-hint">Dafür müssen zwei Titel auf dem Pult liegen.</span> : null}
          </>
        )}
        <span className="am-hint" role="status">{padError || dropStatus}</span>
      </AmCard>

      {/* Save Dialog */}
      {showSaveDialog && selectedProfile && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
          <div className="bg-neutral-900 border border-neutral-700 rounded-lg p-4 w-80">
            <h3 className="text-sm font-bold text-neutral-100 mb-2">Preset speichern</h3>
            <input
              type="text"
              value={newPresetName}
              onChange={(e) => setNewPresetName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void handleSave()}
              placeholder="Name des Presets..."
              className="w-full bg-neutral-800 border border-neutral-700 rounded px-2 py-1 text-xs text-neutral-100 mb-3 focus:outline-none focus:ring-2 focus:ring-cyan-400"
              autoFocus
            />
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => { setShowSaveDialog(false); setNewPresetName(''); }}
                className="px-3 py-1 text-xs text-neutral-400 hover:text-neutral-200"
              >
                Abbrechen
              </button>
              <button
                onClick={() => void handleSave()}
                disabled={!newPresetName.trim()}
                className="px-3 py-1 text-xs bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 rounded text-cyan-200 disabled:opacity-50"
              >
                Speichern
              </button>
            </div>
          </div>
        </div>
      )}

      <details className="am-a-more" onToggle={(e) => setMoreOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary className="am-lbl">Erweitert · KI-Chat · Presets</summary>
        {moreOpen ? (
          <div className="am-a-moregrid">
            <div className="am-a-morebox"><AiChatPanel /></div>
            <div className="am-a-morebox"><DropPresetBrowser /></div>
          </div>
        ) : null}
      </details>
    </div>
  );
});

/**
 * Main DropTerminal Component
 * Wrapped with DropProvider
 */
export const DropTerminal = React.memo(function DropTerminal() {
  return (
    <DropProvider>
      <DropTerminalContent />
    </DropProvider>
  );
});
