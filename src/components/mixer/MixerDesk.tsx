/**
 * mixerMONK · Pult nach den Vorlagen des Betreibers
 * =================================================
 * Vorlagen: public/uidesign/uimixerMONKdigital.png (Aufbau des Pults),
 * uimixerMONKechtbild.PNG (CDJ · DJM · DJS nebeneinander) und
 * uimixercontroller1–3 (die drei Controller-Skins).
 *
 *   [Controller links] [Sprungleiste · Master · 4 Kanalzüge · Bank/Makros] [Controller rechts]
 *   Crossfader mit Bank-Pegeln I/II darunter.
 *
 * - 8 neutrale Kanäle in 2 Bänken (A = 1–4, B = 5–8). Kein Kanal gehört einem
 *   Plugin (Betreiber 2026-12-22): jeder wählt seinen Eingang frei – eine
 *   Klangquelle oder einen Titel (src/core/mixer/deskInputs.ts). Eingeschaltete
 *   Quellen legt das Pult auf den ersten freien Kanal. Jeder Kanal hat ▶ ■ SYNC.
 * - Controller links/rechts ein-/ausblendbar (0–2), Skins CDJ · Pads · Bibliothek.
 * - Nicht übernommen (Betreiber 2026-10-07: selten benutzt): Effekt-Tabelle,
 *   Szenen, Booth/Kopfhörer/Mic-Regler.
 * - Nur der Halter bedient das Pult. Der ganze Stand liegt in der Session
 *   (`writePluginSettings('mixer', …)`); wer übernimmt, startet damit – auch in
 *   der Audio-Engine. Wo die Engine eine Schnittstelle hat, wirkt der Regler
 *   sofort (Kanal-Gain/EQ/Pan/PFL, Master, Tempo, Transport, Pads, Steps).
 * - ▶/■ der Plugin-Streifen (Session, `pluginTransport.ts`) setzt dieses Gerät
 *   um: ■ = Kanal stumm, ▶ = Kanal offen und einmal anspielen.
 */
import { deskChannelGain } from '../../core/mixer/deskChannel';
import { buildMacroActive, MacroLatch, shouldApplyMacro } from '../../core/mixer/macroCurves';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useDeviceLayout } from '../../hooks/useDeviceLayout';
import { webRTCManager } from '../../utils/WebRTCManager';
import { audioEngine } from '../../utils/audioEngine';
import { analyzeMusic } from '../../utils/audioAnalyzer';
import { setNowPlaying } from '../../core/visual/nowPlaying';
import { KEY_COMPAT_LABEL, camelotFromAnalysis, effectiveDeckKey, formatDeckKey, keyCompatibility } from '../../core/mixer/deckKey';
import { rateFromPitch } from '../../core/mixer/deckTempo';
import { ALL_TRACKS, type TrackType } from '../../types';
import { type MusicTrack } from '../../data/musicLibrary';
import { useMusicCatalog } from '../../data/musicCatalog';
import { type AutoloadSong, clearAutoloadSong, loadAutoloadSong, saveAutoloadSong } from '../../core/session/autoloadSong';
import { DESK_SOURCES, autoPatchInputs, busOfInput, deskInputs, isDeskSource, selectDeskInput, sourceOfBus, titleBus } from '../../core/mixer/deskInputs';
import { onDeskLoadTitle } from '../../core/mixer/deskLoad';
import { forgetPad, playPad } from '../../utils/dropPlayer';
import { useDjDesk } from './useDjDesk';
import { ForDjList } from '../ForDjList';
import { mergeKnown, readPluginSettings, writePluginSettings } from '../../utils/pluginSettings';
import { useLivePluginSettings } from '../../hooks/useLivePluginSettings';
import { usePluginManager } from '../../context/PluginManagerContext';
import { useModuleState } from '../../context/ModuleStateContext';
import { pluginModeOf, pluginOwnerOf } from '../../core/session/pluginMode';
import { isPluginSynced, pluginSyncVersion, setPluginSync, subscribePluginSync } from '../../core/session/pluginSync';
import { HANDOFF_ONLY, readPluginTransport } from '../../core/session/pluginTransport';
import { SIGNAL_CHAIN } from '../../plugins/signalChain';
import { personColor, personLabel, useSessionPeople } from '../../core/session/sessionPeople';
import { useMainLevel } from '../../core/audio/mainLevel';
import { AM_MODULE, AmFader, AmHFader, AmKnob, AmMeter, AmSeg, AmToggle, amColor } from '../am/amUi';
import { sanitizeMasterDeck } from '../../core/mixer/deckControls';
import { DESK_CHANNEL_EVENT, type DeskChannelControl } from '../../core/input/shortcuts';
import { DeckController, freshSide, mapTempoNow, useDeckActionEvents, type DeckControllerProps, type DeckSide, type DeckSkin, type PadPage } from './DeckControllers';
import { sanitizeLoop, sanitizeSavedLoops } from '../../core/mixer/deckLoops';
import { TIME_SIGNATURES, sanitizeTimeSignature, type TimeSignature } from '../../core/audio/live/V2Metronome';
import { sanitizeTempoMap, type TempoChange } from '../../core/audio/live/meter';
import { DjView } from './DjView';
import { TitleSelect, TitleShelf, uploadSongs } from './TitleShelf';
import { DESK_DROP_EVENT, type DeskDragItem, type DeskDropTarget } from './deskDrag';
import { titleErrorText } from '../../core/audio/titleSource';
import { DECK_NOTICE_EVENT } from '../../core/input/shortcuts';
import { readMonkDragItem } from '../../core/session/sessionScratchpad';
import { TempoMapEditor } from './TempoMapEditor';

/* ------------------------------------------------------------------ */
/* Stand                                                               */
/* ------------------------------------------------------------------ */

type Xf = 'A' | 'T' | 'B';
interface DeskChannel {
  trim: number; hi: number; mid: number; low: number; filter: number; send: number; pan: number;
  fader: number; mute: boolean; solo: boolean; cue: boolean; xf: Xf;
  /** Eingang: '' (frei), Klangquelle oder 'title:<Bus>'. */
  input: string;
}
interface DeskState {
  channels: DeskChannel[];
  /** Eingeschaltete Quellen, die der Halter bewusst vom Pult genommen hat (kein Auto-Auflegen). */
  unpatched: string[];
  xfd: number; curve: 'smooth' | 'cut'; master: number;
  bank: 'A' | 'B'; fxLock: boolean; keyLock: boolean;
  key: string;
  /** TODO 2.6 I3: Taktart des Projekts (gemeinsam, nur der Halter schreibt). */
  timeSig: TimeSignature;
  /** TODO 2.6 I4: Tempo-Map (nur vorhanden, wenn nicht leer; nur der Halter schreibt). */
  tempoMap?: TempoChange[];
  macros: { flt: number; fx: number; build: number };
  left: DeckSide; right: DeckSide;
  /** E3: Tempo-Master-Deck (nur der Halter schreibt). */
  deckMaster: 'L' | 'R' | null;
  /** Stand kennt schon zwei volle Decks (seit 2026-12-23); ältere Stände zeigen rechts einmalig das Deck statt der Pads. */
  djLayout: true;
}

const TRACKS: TrackType[] = ALL_TRACKS.slice(0, 8);
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'H'];
const KEYS = NOTES.flatMap((n) => [`${n}-Dur`, `${n}-Moll`]);
const SKINS: DeckSkin[] = ['cdj', 'pads', 'lib'];
const PAGES: PadPage[] = ['drop', 'drum', 'chord', 'voc'];

const freshChannel = (): DeskChannel => ({
  trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0, pan: 0, fader: 0.75, mute: false, solo: false, cue: false, xf: 'T', input: '',
});
const freshState = (): DeskState => ({
  channels: Array.from({ length: 8 }, freshChannel),
  unpatched: [],
  xfd: 0.5, curve: 'smooth', master: 0.8, bank: 'A', fxLock: false, keyLock: false, key: 'A-Moll', timeSig: '4/4',
  macros: { flt: 0, fx: 0, build: 0 },
  left: freshSide('cdj', 0), right: freshSide('cdj', 1),
  deckMaster: null, djLayout: true,
});

function restoreSide(base: DeckSide, saved: unknown): DeckSide {
  const s = mergeKnown(base, saved);
  const fix = (arr: unknown[], len: number, ok: (v: unknown) => boolean, def: unknown) =>
    Array.from({ length: len }, (_, i) => (ok(arr[i]) ? arr[i] : def));
  return {
    ...s,
    skin: SKINS.includes(s.skin) ? s.skin : base.skin,
    page: PAGES.includes(s.page) ? s.page : base.page,
    ch: Math.max(0, Math.min(7, Math.round(s.ch))),
    pitch: Math.max(-1, Math.min(1, s.pitch)),
    cue: Number.isFinite(s.cue) && s.cue >= 0 ? s.cue : 0,
    loop: sanitizeLoop((saved as { loop?: unknown } | null)?.loop),
    saved: sanitizeSavedLoops((saved as { saved?: unknown } | null)?.saved),
    quant: s.quant === true,
    keyLock: s.keyLock === true,
    slip: s.slip === true,
    scratch: s.scratch === true,
    cues: fix(s.cues, 8, (v) => typeof v === 'number' && Number.isFinite(v), -1) as number[],
    steps: fix(s.steps, 16, (v) => typeof v === 'boolean', false) as boolean[],
    knobs: fix(s.knobs, 6, (v) => typeof v === 'number' && Number.isFinite(v), 0.5) as number[],
  };
}

/** TODO 2.6 I4: leere Map wird nicht gespeichert (Stand wie vor der Tempo-Map). */
function tempoMapField(raw: unknown): { tempoMap?: TempoChange[] } {
  const map = sanitizeTempoMap(raw);
  return map.length > 0 ? { tempoMap: map } : {};
}

/** Gespeicherten Stand prüfen: nur bekannte Felder, richtige Typen. */
export function restoreState(saved: unknown): DeskState {
  const base = freshState();
  const desk = (saved as { desk?: Partial<DeskState> } | null)?.desk;
  if (!desk || typeof desk !== 'object') return base;
  // Stände von vor der freien Eingangswahl starten leer; laufende Quellen legt das Pult auf.
  const stored = Array.isArray(desk.channels) && desk.channels.some((c) => typeof (c as { input?: unknown } | null)?.input === 'string');
  const inputs = stored ? deskInputs(desk) : null;
  const channels = Array.isArray(desk.channels)
    ? base.channels.map((c, i) => {
      const s = mergeKnown(c, desk.channels?.[i]);
      return { ...s, xf: (['A', 'T', 'B'] as Xf[]).includes(s.xf) ? s.xf : 'T', input: inputs?.[i] ?? '' };
    })
    : base.channels;
  const flat = mergeKnown({ xfd: base.xfd, master: base.master, fxLock: base.fxLock, keyLock: base.keyLock, key: base.key }, desk);
  return {
    ...base,
    ...flat,
    key: KEYS.includes(flat.key) ? flat.key : base.key,
    timeSig: sanitizeTimeSignature(desk.timeSig),
    ...tempoMapField(desk.tempoMap),
    curve: desk.curve === 'cut' ? 'cut' : 'smooth',
    bank: desk.bank === 'B' ? 'B' : 'A',
    macros: mergeKnown(base.macros, desk.macros),
    left: restoreSide(base.left, desk.left),
    right: { ...restoreSide(base.right, desk.right), ...(desk.djLayout !== true && desk.right?.skin === 'pads' ? { skin: 'cdj' as const } : {}) },
    deckMaster: sanitizeMasterDeck(desk.deckMaster),
    unpatched: Array.isArray(desk.unpatched) ? desk.unpatched.filter(isDeskSource) : [],
    channels,
  };
}

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

function effectiveGain(s: DeskState, i: number, stopped: boolean[]): number {
  // Dieselbe Rechnung wie der Backend-Main (`src/core/mixer/deskChannel.ts`).
  return deskChannelGain(s, i, stopped[i]);
}
/** Engine-Bus eines Eingangs; frei → null. */
function trackOf(input: string): TrackType | null {
  const bus = busOfInput(input);
  return bus === null ? null : TRACKS[bus];
}
/** Name des Eingangs für die Oberfläche. */
const inputName = (input: string): string => (isDeskSource(input) ? AM_MODULE[input]?.name ?? input : titleBus(input) !== null ? 'Titel' : 'frei');

function pushChannel(s: DeskState, i: number, stopped: boolean[]): void {
  const t = trackOf(s.channels[i].input);
  if (t) pushBus(s, i, t, stopped);
}
function pushBus(s: DeskState, i: number, t: TrackType, stopped: boolean[]): void {
  const c = s.channels[i];
  audioEngine.setChannelGain(t, effectiveGain(s, i, stopped));
  // DJ-Kanal-EQ (Betreiber 2026-12-15): Pult-Stand → V2-Kanalzug, wie Backend-Main.
  audioEngine.setChannelEqBands(t, c.low, c.mid, c.hi);
  audioEngine.setChannelFilter(t, c.filter);
  audioEngine.setChannelPan(t, c.pan);
  audioEngine.setChannelSend(t, c.send);
  // CUE folgt dem Stand (Undo, Umzug, Halterwechsel), sonst leuchtet die Taste ohne Vorhören.
  if (audioEngine.getPflTracks().includes(t) !== c.cue) audioEngine.setChannelPfl(t, c.cue);
}
function pushAll(s: DeskState, stopped: boolean[], modes: Record<string, string | undefined>): void {
  const used = s.channels.map((c) => trackOf(c.input));
  audioEngine.setDeskRouting(
    used.filter((t): t is TrackType => t !== null),
    s.channels.flatMap((c) => (titleBus(c.input) !== null ? [trackOf(c.input) as TrackType] : [])),
  );
  // Was auf keinem Kanal liegt, ist nicht im Mix (die Hörprobe läuft nur auf diesem Gerät).
  for (const t of TRACKS) {
    if (used.includes(t)) continue;
    if (audioEngine.getPreviewTrack() === t) continue;
    // Die Sampler-Pads spielen mehrstimmig über weitere Busse: ist deren Quelle aus, gehören sie zum Sampler-Kanal.
    const bus = TRACKS.indexOf(t);
    const src = sourceOfBus(bus);
    const sampler = s.channels.findIndex((c) => c.input === 'syntisampler');
    if (sampler >= 0 && src && (modes[src] || 'OFF') === 'OFF') pushBus(s, sampler, t, stopped);
    else {
      if (audioEngine.getPflTracks().includes(t)) audioEngine.setChannelPfl(t, false);
      audioEngine.setChannelGain(t, 0);
    }
  }
  for (let i = 0; i < 8; i += 1) pushChannel(s, i, stopped);
}

/** ■ eines Plugins gilt für den Kanal, auf dem es liegt; Titel kennen kein Plugin-■. */
const stoppedOf = (s: DeskState): boolean[] => s.channels.map((c) => isDeskSource(c.input) && !readPluginTransport(c.input).playing);

const goTo = (id: string) => document.getElementById(`rack-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

/* ------------------------------------------------------------------ */
/* Kanalzug                                                            */
/* ------------------------------------------------------------------ */

const notice = (text: string) => window.dispatchEvent(new CustomEvent(DECK_NOTICE_EVENT, { detail: text }));

function ChannelStrip({ i, c, level, src, inputs, title, loading, catalog, onDropData, onInput, onTitle, onStop, owner, mode, synced, canSync, stopped, onPatch, onCue, onPlay, onSync, disabled }: {
  loading: boolean; onDropData: (e: React.DragEvent) => void;
  inputs: string[]; title: MusicTrack | null; catalog: MusicTrack[]; onInput: (v: string) => void; onTitle: (t: MusicTrack) => void; onStop: () => void;
  i: number; c: DeskChannel; level: number; src: string; owner: string; mode: string; synced: boolean; canSync: boolean; stopped: boolean;
  onPatch: (p: Partial<DeskChannel>) => void; onCue: () => void; onPlay: () => void; onSync: () => void; disabled: boolean;
}) {
  const m = AM_MODULE[src];
  const n = i + 1;
  const isTitle = titleBus(c.input) !== null;
  const free = c.input === '';
  return (
    <div className="am-cs" style={{ ['--c' as string]: free ? '#5b6579' : amColor(src) }} data-channel={n} data-desk-drop={`ch:${i}`}
      onDragOver={(e) => { if (!disabled) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; e.currentTarget.classList.add('am-dropover'); } }}
      onDragLeave={(e) => e.currentTarget.classList.remove('am-dropover')}
      onDrop={(e) => { e.currentTarget.classList.remove('am-dropover'); onDropData(e); }}>
      <div className="am-chd">{n}{loading ? ' · lädt …' : ''}</div>
      <select className="am-sel am-csin" aria-label={`Eingang Kanal ${n}`} title={`Eingang für Kanal ${n} frei wählen`} disabled={disabled}
        value={isTitle ? 'title' : c.input} onChange={(e) => onInput(e.target.value)}>
        <option value="">– frei –</option>
        <option value="title">Titel</option>
        {DESK_SOURCES.map((id) => {
          const at = inputs.indexOf(id);
          return <option key={id} value={id}>{AM_MODULE[id]?.name ?? id}{at >= 0 && at !== i ? ` (von K${at + 1})` : ''}</option>;
        })}
      </select>
      {isTitle ? (
        <TitleSelect className="am-sel am-csin" aria-label={`Titel Kanal ${n}`} disabled={disabled} title={title} catalog={catalog} onTitle={onTitle} />
      ) : (
        <span className="am-own">{free ? 'Eingang wählen' : <><b>{owner}</b> · {mode}{stopped ? ' · ■' : ''}</>}</span>
      )}
      <div className="am-k2">
        <AmKnob size="s" gold value={c.hi} min={-26} max={6} def={0} unit="db" label="Hi" title={`Höhen Kanal ${n}`} onChange={(v) => onPatch({ hi: v })} disabled={disabled} />
        <AmKnob size="s" value={c.trim} min={-12} max={12} def={0} unit="db" label="Trim" title={`Trim Kanal ${n}`} onChange={(v) => onPatch({ trim: v })} disabled={disabled} />
        <AmKnob size="s" gold value={c.mid} min={-26} max={6} def={0} unit="db" label="Mid" title={`Mitten Kanal ${n}`} onChange={(v) => onPatch({ mid: v })} disabled={disabled} />
        <AmKnob size="s" value={c.filter} min={-1} max={1} def={0} unit="flt" label="Filter" title={`Filter Kanal ${n}: links Tiefpass, rechts Hochpass`} onChange={(v) => onPatch({ filter: v })} disabled={disabled} />
        <AmKnob size="s" gold value={c.low} min={-26} max={6} def={0} unit="db" label="Low" title={`Bässe Kanal ${n}`} onChange={(v) => onPatch({ low: v })} disabled={disabled} />
        <AmKnob size="s" value={c.send} min={0} max={1} def={0} unit="pct" label="Send" title={`Effekt-Send Kanal ${n}`} onChange={(v) => onPatch({ send: v })} disabled={disabled} />
        <AmKnob size="s" value={c.pan} min={-1} max={1} def={0} unit="bi" label="Pan" title={`Panorama Kanal ${n}`} onChange={(v) => onPatch({ pan: v })} disabled={disabled} />
        <div className="am-r3" style={{ alignSelf: 'center' }}>
          <AmToggle kind="m" on={c.mute} onClick={() => onPatch({ mute: !c.mute })} title="Stumm" ariaLabel={`Mute Kanal ${n}`} disabled={disabled}>M</AmToggle>
          <AmToggle kind="s" on={c.solo} onClick={() => onPatch({ solo: !c.solo })} title="Solo" ariaLabel={`Solo Kanal ${n}`} disabled={disabled}>S</AmToggle>
        </div>
      </div>
      <button type="button" className={`am-cuebtn ${c.cue ? 'am-on' : ''}`} aria-pressed={c.cue} aria-label={`CUE Kanal ${n}${c.cue ? ' aktiv' : ''}`} title="Vorhören (Kopfhörer)" disabled={disabled} onClick={onCue}>CUE</button>
      <div className="am-fz">
        <AmMeter level={level} />
        <AmFader value={c.fader} def={0.75} label={`Kanalfader ${n}`} onChange={(v) => onPatch({ fader: v })} disabled={disabled} />
      </div>
      <div className="am-xf" role="group" aria-label={`Crossfader-Zuweisung Kanal ${n}`}>
        {([['A', 'A'], ['T', 'THRU'], ['B', 'B']] as [Xf, string][]).map(([v, l]) => (
          <button key={v} type="button" className={c.xf === v ? 'am-on' : ''} aria-pressed={c.xf === v} disabled={disabled} onClick={() => onPatch({ xf: v })}>{l}</button>
        ))}
      </div>
      <div className="am-pp">
        <button type="button" className={`am-syncb ${synced ? 'am-on' : ''}`} aria-pressed={synced} aria-label={`SYNC Kanal ${n}`}
          title={canSync ? 'SYNC gegen Main: Start auf dem nächsten Takt' : 'SYNC stellt der Halter der Quelle'} disabled={!canSync} onClick={onSync}>
          ⟲ SYNC
        </button>
        <button type="button" className="am-play" aria-label={`Kanal ${n} auf Main spielen`} title={free ? 'Erst einen Eingang wählen' : isTitle ? 'Titel spielen' : mode === 'OFF' ? `Quelle ${m?.name ?? src} ist OFF` : 'Auf Main spielen'} disabled={disabled || c.mute || free || (isTitle && !title)} onClick={onPlay}>▶</button>
        <button type="button" className="am-play" aria-label={`Kanal ${n} stoppen`} title="Diesen Kanal anhalten" disabled={disabled || free} onClick={onStop}>■</button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Pult                                                                */
/* ------------------------------------------------------------------ */

export const MixerDesk = React.memo(function MixerDesk() {
  const [s, setS] = useState<DeskState>(() => restoreState(readPluginSettings('mixer')));
  const sRef = useRef(s);
  const people = useSessionPeople();
  const { pluginLocks } = usePluginManager();
  const { moduleStates } = useModuleState();
  const modesRef = useRef(moduleStates);
  useLayoutEffect(() => { modesRef.current = moduleStates; });
  const isOn = (id: string) => (modesRef.current[id] || 'OFF') !== 'OFF';
  useSyncExternalStore(subscribePluginSync, pluginSyncVersion, pluginSyncVersion);

  const phone = useDeviceLayout().device === 'phone';
  const [isHolder, setIsHolder] = useState(() => webRTCManager.isMainOutOwner);
  const [playing, setPlaying] = useState(() => audioEngine.getIsPlaying());
  const [bpm, setBpmState] = useState(() => audioEngine.getBpm());
  // TODO 2.6 I4-Rest: Tempo an der Transportposition (Tempo-Map); ohne Map = `bpm`.
  const [mapBpm, setMapBpm] = useState<number | null>(() => { const t = mapTempoNow(); return t?.mapped ? t.bpm : null; });
  const curBpm = mapBpm ?? bpm;
  const main = useMainLevel();
  const tapTimes = useRef<number[]>([]);
  // ▶/■ der Plugin-Streifen (Session) – dieses Gerät setzt sie um, wenn es den Main-Ton hat.
  const [stopped, setStopped] = useState<boolean[]>(() => stoppedOf(s));
  const stoppedRef = useRef(stopped);
  const lastPlayAt = useRef<Record<string, number>>(Object.fromEntries(DESK_SOURCES.map((src) => [src, readPluginTransport(src).at])));

  // Autoload Kanal 1 und Titel je Kanal (Titel brauchen Audiodaten – nicht im Stand).
  const autoloadSong = useMemo(() => loadAutoloadSong(), []);
  const musicCatalog = useMusicCatalog();
  const autoloadTrack = useMemo<MusicTrack | null>(
    () => (autoloadSong ? musicCatalog.find((t) => t.url === autoloadSong.url) ?? null : null),
    [autoloadSong, musicCatalog],
  );
  const [autoload, setAutoload] = useState<AutoloadSong | null>(() => autoloadSong);
  const [titles, setTitles] = useState<(MusicTrack | null)[]>(() => Array<MusicTrack | null>(8).fill(null));
  const titlesRef = useRef(titles);
  const [loading, setLoading] = useState<boolean[]>(() => Array<boolean>(8).fill(false));
  const [shelf, setShelf] = useState(true);
  const loadTitleRef = useRef<(i: number, t: MusicTrack) => { bus: TrackType; ready: Promise<boolean> } | null>(() => null);
  /** Belegung, mit der die Engine zuletzt geladen wurde (Ausgangspunkt für jeden Umzug). */
  const routedInputs = useRef<string[]>(Array<string>(8).fill(''));
  const routeRef = useRef<(restoreTitles: boolean) => void>(() => {});
  /** Zuletzt vom Kanal genommener Titel (für Undo). */
  const lostTitles = useRef<(MusicTrack | null)[]>(Array<MusicTrack | null>(8).fill(null));
  const [analysis, setAnalysis] = useState<Record<number, string>>({});
  // F3: erkannte Camelot-Tonart je Kanal (aus dem vorhandenen Analyseergebnis).
  const [camelots, setCamelots] = useState<Record<number, string>>({});

  /* ---- Stand ändern: Engine + Session ---- */
  const update = (fn: (prev: DeskState) => DeskState, push: 'all' | number | 'none' = 'none') => {
    const next = fn(sRef.current);
    sRef.current = next;
    setS(next);
    if (push === 'all') pushAll(next, stoppedRef.current, modesRef.current);
    else if (typeof push === 'number') {
      // Der Sampler-Kanal führt auch seine Zusatzstimmen mit (pushAll).
      if (next.channels[push].input === 'syntisampler') pushAll(next, stoppedRef.current, modesRef.current);
      else pushChannel(next, push, stoppedRef.current);
    }
  };
  const patchChannel = (i: number, p: Partial<DeskChannel>) => {
    update((prev) => ({ ...prev, channels: prev.channels.map((c, k) => (k === i ? { ...c, ...p } : c)) }), p.solo !== undefined ? 'all' : i);
  };
  const patchSide = (side: 'left' | 'right', p: Partial<DeckSide>) => update((prev) => ({ ...prev, [side]: { ...prev[side], ...p } }));
  // E3: Master-Deck in der Session; nur der Halter (Deck-Handler prüfen `disabled`).
  const setMasterDeck = (m: 'L' | 'R' | null) => { if (!disabled) update((prev) => (prev.deckMaster === m ? prev : { ...prev, deckMaster: m })); };

  useEffect(() => {
    writePluginSettings('mixer', { desk: s });
  }, [s]);

  // J4: Session-Stand live übernehmen (Automation, Undo/Redo). Der Halter gibt
  // ihn an die lokale Engine; Main rendert Backend-Main aus dem Server-Stand.
  useLivePluginSettings<Record<string, unknown>>('mixer', (desk) => {
    const next = restoreState({ desk });
    sRef.current = next;
    setS(next);
    if (webRTCManager.isMainOutOwner) routeRef.current(true);
  }, { section: 'desk' });

  // Halterwechsel, Transport, Tempo und ▶/■ der Plugins im UI-Takt nachziehen.
  const holderRef = useRef(false);
  useEffect(() => {
    const t = window.setInterval(() => {
      const now = webRTCManager.isMainOutOwner;
      if (now && !holderRef.current) {
        const restored = restoreState(readPluginSettings('mixer'));
        sRef.current = restored;
        setS(restored);
        routeRef.current(false);
      }
      // COLLAB-P1-005: verlorenes main-out-update nachziehen. Das Event ist
      // einmalig und kein Snapshot traegt masterVolume (server/realtime.ts:
      // session-state/resync ohne main-out) - geht es bei einem NICHT-Halter
      // verloren (Socket-Reconnect-Luecke, Spaetregistrierung, wirfender
      // Listener im unisolierten Dispatch), blieb der gespiegelte LEVEL-Regler
      // dauerhaft auf dem Startwert. Der Session-Settings-Store traegt den
      // entprellten Desk-Stand des Halters (plugin-settings-Broadcast); master
      // wird hier nachgezogen - write() ist haltergeschuetzt, es geht nichts
      // zurueck an den Server.
      if (!now) {
        const holderDesk = restoreState(readPluginSettings('mixer'));
        if (Number.isFinite(holderDesk.master) && Math.abs(holderDesk.master - sRef.current.master) > 0.005) {
          update((prev) => ({ ...prev, master: holderDesk.master }));
        }
      }
      holderRef.current = now;
      setIsHolder(now);
      setPlaying(audioEngine.getIsPlaying());
      setBpmState(audioEngine.getBpm());
      const tempoNow = mapTempoNow();
      setMapBpm(tempoNow?.mapped ? tempoNow.bpm : null);
      const nextStopped = stoppedOf(sRef.current);
      if (nextStopped.some((v, i) => v !== stoppedRef.current[i])) {
        stoppedRef.current = nextStopped;
        setStopped(nextStopped);
        if (now) pushAll(sRef.current, nextStopped, modesRef.current);
      }
      for (const src of DESK_SOURCES) {
        const x = readPluginTransport(src);
        if (x.playing && x.at > lastPlayAt.current[src]) {
          lastPlayAt.current[src] = x.at;
          const track = trackOf(src);
          if (now && track && !HANDOFF_ONLY.has(src)) audioEngine.triggerEvent(track, 0.9);
        }
      }
    }, 300);
    return () => window.clearInterval(t);
  }, []);

  // Main-Out anderer Clients auf den Fader spiegeln (nicht zurücksenden).
  useEffect(() => webRTCManager.addMainOutUpdateListener((msg: { param?: unknown; value?: unknown }) => {
    if (String(msg?.param ?? '') !== 'masterVolume') return;
    const v = Number(msg?.value);
    if (Number.isFinite(v)) update((prev) => ({ ...prev, master: v }));
  }), []);

  // Autoload: Kanal 1 liegt bereit und startet nach der ersten Geste.
  useEffect(() => {
    if (!autoloadTrack) return;
    if (!isHolder) return;
    // Nie eine laufende Quelle oder einen hier geladenen Titel von Kanal 1 werfen (z. B. bei der Übernahme).
    const on1 = sRef.current.channels[0].input;
    if (titlesRef.current[0] || (isDeskSource(on1) && (modesRef.current[on1] || 'OFF') !== 'OFF')) return;
    loadTitleRef.current(0, autoloadTrack);
  }, [autoloadTrack, isHolder]);
  useEffect(() => {
    if (!autoload) return;
    const start = () => { if (webRTCManager.isMainOutOwner) void audioEngine.play(); };
    window.addEventListener('pointerdown', start, { once: true });
    window.addEventListener('keydown', start, { once: true });
    return () => {
      window.removeEventListener('pointerdown', start);
      window.removeEventListener('keydown', start);
    };
  }, [autoload]);

  /* ---- Makros: DJ-Transitions-Steuerung ---- */
  // Macro 1 (flt): Filter über die Summe - wendet Filter-Wert auf alle Kanäle an
  // Macro 2 (fx): Effekt-Returns lauter - Master-Effekte verstärken
  // Macro 3 (build): Build-up (Hochpass + Hall) - Transitionseffekt
  const macroFltRef = useRef(s.macros.flt);
  useEffect(() => {
    if (!webRTCManager.isMainOutOwner) return;
    if (shouldApplyMacro('flt', s.fxLock, s.macros.flt, macroFltRef.current)) {
      // Filter über die Summe (nur lokaler V2-Monitor, s. macroCurves.ts)
      audioEngine.setMasterFilter(s.macros.flt);
      macroFltRef.current = s.macros.flt;
    }
  }, [s.macros.flt, s.fxLock]);

  // Makro 2/3 + FX LOCK: derselbe Riegel wie im Backend-Main (`MacroLatch`), damit
  // der Monitor des Halters exakt wie die PA einfriert und nachzieht.
  const macroFxLatch = useRef(new MacroLatch('fx'));
  useEffect(() => {
    if (!webRTCManager.isMainOutOwner) return;
    if (macroFxLatch.current.update(s.macros.fx, s.fxLock)) {
      // Makro 2: skaliert die Pult-Sends (wie Backend-Main)
      audioEngine.setMasterEffectLevel(macroFxLatch.current.applied);
    }
  }, [s.macros.fx, s.fxLock]);

  const macroBuildLatch = useRef(new MacroLatch('build'));
  useEffect(() => {
    if (!webRTCManager.isMainOutOwner) return;
    if (macroBuildLatch.current.update(s.macros.build, s.fxLock)) {
      // Build-up: Hall + FX
      audioEngine.applyBuildUp(buildMacroActive(macroBuildLatch.current.applied));
    }
  }, [s.macros.build, s.fxLock]);

  const disabled = !isHolder;
  const inputs = s.channels.map((c) => c.input);
  /** Plugin je Kanal ('' bei Titel/frei), Anzeigename und Engine-Bus je Kanal. */
  const chSrc = inputs.map((v) => (isDeskSource(v) ? v : ''));
  const chNames = inputs.map(inputName);
  const chTracks = inputs.map(trackOf);
  const idx = s.bank === 'A' ? [0, 1, 2, 3] : [4, 5, 6, 7];
  // Kanalpegel: Main-Pegel × Kanal-Anteil (bis die v2-Kette eigene Kanalpegel liefert).
  const levels = s.channels.map((_, i) => (inputs[i] ? Math.min(1, main.level * effectiveGain(s, i, stopped)) : 0));
  // Getrennte L/R-Meter am Master (echte Werte aus dem Mess-SAB des V2-Sinks).
  const mv = audioEngine.readMeterValues();
  const mvLevels = mv
    ? { l: mv.peakL, r: mv.peakR, peakL: mv.peakHoldL, peakR: mv.peakHoldR }
    : { l: main.level, r: main.level, peakL: main.peak, peakR: main.peak };

  /* ---- Aktionen ---- */
  const setBpm = (v: number) => {
    const b = Math.max(30, Math.min(300, Math.round(v * 10) / 10));
    audioEngine.setBpm(b);
    setBpmState(b);
  };
  const tap = () => {
    const now = performance.now();
    const t = tapTimes.current.filter((x) => now - x < 2500);
    t.push(now);
    tapTimes.current = t;
    if (t.length >= 3) {
      const gaps = t.slice(1).map((x, k) => x - t[k]);
      setBpm(60000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length));
    }
  };
  /**
   * Eingänge übernehmen. Titel gehen mit ihrem Kanal: wechselt nur der interne Bus,
   * wird der Titel dort neu bereitgelegt; verlässt er den Kanal, ist er weg.
   */
  const applyInputs = (next: string[], removed?: string[]) => {
    if (next.every((v, i) => v === sRef.current.channels[i].input) && !removed) return;
    update((prev) => ({
      ...prev,
      unpatched: removed ?? prev.unpatched,
      channels: prev.channels.map((c, i) => (c.input === next[i] ? c : { ...c, input: next[i], cue: false })),
    }), 'none');
    routeInputs(false);
  };
  /** Engine auf die Belegung in `sRef` bringen; Titel ziehen mit und laufen auf dem neuen Bus weiter. */
  const routeInputs = (restoreTitles: boolean) => {
    const before = routedInputs.current;
    const next = sRef.current.channels.map((c) => c.input);
    routedInputs.current = next;
    const carried = before.map((v, i) => {
      const from = v !== next[i] && titleBus(v) !== null && titleBus(next[i]) !== null ? trackOf(v) : null;
      return from && titlesRef.current[i] ? audioEngine.carryTitle(from) : null;
    });
    const nextStopped = stoppedOf(sRef.current);
    stoppedRef.current = nextStopped;
    setStopped(nextStopped);
    pushAll(sRef.current, nextStopped, modesRef.current);
    next.forEach((v, i) => {
      if (v === before[i]) return;
      const track = titleBus(v) !== null ? trackOf(v) : null;
      const t = titlesRef.current[i];
      if (!track) { if (t) { lostTitles.current[i] = t; setTitle(i, null); } return; }
      if (!t) { const lost = lostTitles.current[i]; if (restoreTitles && lost) loadTitle(i, lost); return; }
      void audioEngine.loadTitle(track, t.url).then((ok) => { if (ok) carried[i]?.(track); })
        .catch(() => { if (titlesRef.current[i]?.url === t.url) setTitle(i, null); });
    });
  };
  const setTitle = (i: number, t: MusicTrack | null) => {
    if (!t) setBusy(i, false);
    titlesRef.current = titlesRef.current.map((x, k) => (k === i ? t : x));
    setTitles(titlesRef.current);
    if (!t) {
      setAnalysis((p) => { const n = { ...p }; delete n[i]; return n; });
      setCamelots((p) => ({ ...p, [i]: '' }));
    }
  };
  const setBusy = (i: number, on: boolean) => setLoading((p) => (p[i] === on ? p : p.map((x, k) => (k === i ? on : x))));
  const chooseInput = (i: number, want: string) => {
    if (disabled) return;
    const before = sRef.current.channels.map((c) => c.input);
    const next = selectDeskInput(before, i, want, isOn);
    // Abgenommene Quellen bleiben unten, bis der Halter sie wieder auflegt oder neu einschaltet.
    const removed = [...new Set([...sRef.current.unpatched, ...before.filter(isDeskSource)])].filter((id) => !next.includes(id));
    applyInputs(next, removed);
  };
  const loadTitle = (i: number, t: MusicTrack): { bus: TrackType; ready: Promise<boolean> } | null => {
    if (titleBus(sRef.current.channels[i].input) === null) chooseInput(i, 'title');
    const track = trackOf(sRef.current.channels[i].input);
    if (!track || titleBus(sRef.current.channels[i].input) === null) return null;
    setTitle(i, t);
    setBusy(i, true);
    const ready = audioEngine.loadTitle(track, t.url).then((ok) => { if (titlesRef.current[i]?.url === t.url) setBusy(i, false); return ok; }).catch((e: unknown) => {
      if (titlesRef.current[i]?.url === t.url) setTitle(i, null);
      console.warn('[pult] Titel nicht geladen:', e);
      notice(`„${t.name}“ läuft nicht: ${titleErrorText(e)}`);
      return false;
    });
    // Erst laden, dann analysieren – mit den schon dekodierten Daten statt einem zweiten Download.
    void ready.then((ok) => (ok ? analyzeMusic(t.url, audioEngine.decodedTitle(track)) : null)).then((a) => {
      // Inzwischen liegt ein anderer (oder kein) Titel auf dem Kanal.
      if (titlesRef.current[i]?.url !== t.url) return;
      if (a) setAnalysis((p) => ({ ...p, [i]: `${a.bpm ?? '–'} BPM · ${a.key ?? a.camelot ?? '–'}` }));
      setCamelots((p) => ({ ...p, [i]: camelotFromAnalysis(a) ?? '' }));
    });
    return { bus: track, ready };
  };
  const { positionOf, leadTitle } = useDjDesk({
    channel: (i) => { const c = sRef.current.channels[i]; return { input: c.input, fader: c.fader, track: trackOf(c.input), gain: effectiveGain(sRef.current, i, stoppedRef.current), title: titlesRef.current[i] }; },
    masterChannel: () => (sRef.current.deckMaster === 'R' ? sRef.current.right.ch : sRef.current.deckMaster === 'L' ? sRef.current.left.ch : -1),
    setFader: (i, fader) => patchChannel(i, { fader }),
    putDrop: (i) => chooseInput(i, 'drop'),
  });
  // Vor allen anderen Effekten: Autoload läuft in demselben Durchgang, in dem der Halter wechselt.
  useLayoutEffect(() => { loadTitleRef.current = loadTitle; routeRef.current = routeInputs; });
  // Bibliothek, Aktionsmenü und Befehle legen Titel auf einen Pultkanal (ohne Angabe: der erste freie).
  useEffect(() => onDeskLoadTitle((req) => {
    if (!webRTCManager.isMainOutOwner) return 'Nur wer den Mixer hält, kann Titel laden.';
    const i = req.channel ?? sRef.current.channels.findIndex((c) => c.input === '');
    if (i < 0 || i > 7) return 'Kein Kanal frei – nimm erst einen Eingang vom Pult.';
    const loaded = loadTitleRef.current(i, req.track);
    return loaded ? { channel: i, ...loaded } : 'Der Titel konnte nicht auf das Pult gelegt werden.';
  }), []);
  // Eingeschaltete Quellen landen auf dem ersten freien Kanal; eine ausgeschaltete darf beim nächsten Einschalten wieder.
  const wasOn = useRef<Record<string, boolean>>({});
  useEffect(() => {
    if (!isHolder) return;
    const turnedOff = DESK_SOURCES.filter((id) => wasOn.current[id] && !isOn(id));
    if (turnedOff.includes('drop')) forgetPad();
    for (const id of DESK_SOURCES) wasOn.current[id] = isOn(id);
    const removed = sRef.current.unpatched.filter((id) => !turnedOff.includes(id as (typeof DESK_SOURCES)[number]));
    const next = autoPatchInputs(sRef.current.channels.map((c) => c.input), isOn, removed);
    applyInputs(next, removed.length === sRef.current.unpatched.length ? undefined : removed);
    pushAll(sRef.current, stoppedRef.current, modesRef.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reagiert auf Modus-/Halterwechsel; Pultstand kommt aus sRef
  }, [moduleStates, isHolder]);
  const applyMaster = (v: number) => {
    // TODO 3.5: nur Session-Pult; Monitor folgt über useMonitorDeskMaster.
    update((prev) => ({ ...prev, master: v }));
    webRTCManager.sendMainOutUpdate('masterVolume', v);
  };

  // F3: wirksame Tonart je Deck aus Session-Zustand (Kanal, Tempo-Fader, Key Lock).
  const deckKeyL = effectiveDeckKey(camelots[s.left.ch], rateFromPitch(s.left.pitch), s.left.keyLock);
  const deckKeyR = effectiveDeckKey(camelots[s.right.ch], rateFromPitch(s.right.pitch), s.right.keyLock);
  const compat = s.left.on && s.right.on ? keyCompatibility(deckKeyL?.camelot, deckKeyR?.camelot) : null;
  const keyMatch = compat ? KEY_COMPAT_LABEL[compat] : undefined;

  // V8.6: führender Titel (Master-Deck, sonst erstes aktives Deck) für den automatischen Visual-Regisseur
  // (Text-Ebene, Palette aus Tonart). Nur Datenabgabe im Speicher, kein Bedienelement.
  const onAirDeck = s.deckMaster === 'R' && s.right.on ? 'R' as const : s.left.on ? 'L' as const : s.right.on ? 'R' as const : null;
  const onAirCh = onAirDeck ? (onAirDeck === 'R' ? s.right : s.left).ch : -1;
  const onAirTrack = onAirCh >= 0 ? titles[onAirCh] ?? null : null;
  const onAirKey = onAirCh >= 0 ? camelots[onAirCh] ?? '' : '';
  const onAirBus = onAirCh >= 0 ? trackOf(s.channels[onAirCh].input) ?? undefined : undefined;
  useEffect(() => {
    setNowPlaying(onAirTrack ? { artist: onAirTrack.artist, title: onAirTrack.name, key: onAirKey, url: onAirTrack.url, deck: onAirDeck ?? undefined, bus: onAirBus } : null);
  }, [onAirTrack, onAirKey, onAirDeck, onAirBus]);

  /* ---- DJ-Ansicht ---- */
  const [djOpen, setDjOpen] = useState(false);
  /** Titel auf ein Deck: nie ein laufendes Plugin oder das andere Deck verdrängen, dann nimmt das Deck einen freien Kanal. */
  const loadToDeck = (side: 'L' | 'R', t: MusicTrack) => {
    if (disabled) return;
    const key = side === 'L' ? 'left' as const : 'right' as const;
    const other = sRef.current[side === 'L' ? 'right' : 'left'].ch;
    const cur = sRef.current.channels;
    let ch = sRef.current[key].ch;
    if (isDeskSource(cur[ch].input) || ch === other) {
      const free = cur.findIndex((c, i) => i !== other && !isDeskSource(c.input) && !titlesRef.current[i]);
      if (free < 0) return;
      ch = free;
    }
    // Neuer Titel: Cue, Hot Cues und Loop gehören zum alten.
    patchSide(key, { ch, cue: 0, cues: Array(8).fill(-1), loop: null, saved: [], pitch: 0 });
    loadTitle(ch, t);
  };
  /** Ziehen aufs Pult: Titel oder Plugin-Ausgang auf einen Kanal bzw. ein Deck. */
  const dropItem = (item: DeskDragItem, target: DeskDropTarget) => {
    if (disabled) { notice('Nur wer den Mixer hält, legt etwas auf die Kanäle.'); return; }
    if (item.kind === 'title') {
      if ('deck' in target) loadToDeck(target.deck, item.track);
      else loadTitle(target.channel, item.track);
      return;
    }
    if ('deck' in target) { notice('Plugins liegen auf Pultkanälen, nicht auf Decks.'); return; }
    chooseInput(target.channel, item.id);
    if (!isOn(item.id)) notice(`${AM_MODULE[item.id]?.name ?? item.id} liegt auf Kanal ${target.channel + 1}, ist aber noch aus.`);
  };
  /** Ziehen aus dem Browser heraus: Dateien vom Rechner, Rack-Module, Bibliothekseinträge. */
  const dropData = (i: number, e: React.DragEvent) => {
    const files = Array.from(e.dataTransfer.files);
    const module = readMonkDragItem(e);
    e.preventDefault();
    e.stopPropagation();
    if (files.length) {
      if (disabled) { notice('Nur wer den Mixer hält, legt etwas auf die Kanäle.'); return; }
      void uploadSongs(files, (text) => notice(text)).then((done) => { if (done[0] && webRTCManager.isMainOutOwner) loadTitleRef.current(i, done[0]); });
      return;
    }
    if (module) {
      if (isDeskSource(module.id)) dropItem({ kind: 'source', id: module.id }, { channel: i });
      else notice('Dieses Plugin hat keinen eigenen Klang-Ausgang für einen Kanal.');
      return;
    }
    try {
      const s = JSON.parse(e.dataTransfer.getData('application/json')) as { id?: string; name?: string; artist?: string; url?: string };
      if (s.url && s.name) dropItem({ kind: 'title', track: { id: s.id ?? s.url, name: s.name, artist: s.artist ?? '', url: s.url } }, { channel: i });
      else notice('Dieser Eintrag hat keine Audiodatei.');
    } catch { /* etwas anderes gezogen */ }
  };
  const dropRef = useRef(dropItem);
  useLayoutEffect(() => { dropRef.current = dropItem; });
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<{ item: DeskDragItem; target: DeskDropTarget }>).detail; dropRef.current(d.item, d.target); };
    window.addEventListener(DESK_DROP_EVENT, on);
    return () => window.removeEventListener(DESK_DROP_EVENT, on);
  }, []);
  /** Der Crossfader der DJ-Ansicht blendet immer zwischen den beiden Decks. */
  const setDjXfd = (v: number) => update((prev) => ({
    ...prev, xfd: v,
    channels: prev.channels.map((c, i) => (i === prev.left.ch ? { ...c, xf: 'A' as Xf } : i === prev.right.ch ? { ...c, xf: 'B' as Xf } : c)),
  }), 'all');

  const ownerOf = (src: string) => pluginOwnerOf(pluginLocks[src]);
  const modeOfSrc = (src: string) => pluginModeOf(src, moduleStates[src], pluginLocks[src]);
  const bankLevel = (bank: number[]) => Math.max(0, ...bank.map((i) => levels[i]));

  // G4: Tastatur-/MIDI-Deckaktionen unabhängig vom angezeigten Skin oder
  // ausgeblendeten Controller (halter-geprüft, schreiben in die Session).
  const deckShared = { masterDeck: s.deckMaster, setMasterDeck, sources: chSrc, names: chNames, tracks: chTracks, titles, info: analysis, onLoad: loadTitle, bpm: curBpm, setBpm, playing, disabled, keyMatch };
  const deckL: DeckControllerProps = { ...deckShared, side: 'L', s: s.left, set: (p) => patchSide('left', p), otherCh: s.right.ch, keyText: formatDeckKey(deckKeyL), channelStrip: s.channels[s.left.ch], patchChannelStrip: (v) => patchChannel(s.left.ch, v) };
  const deckR: DeckControllerProps = { ...deckShared, side: 'R', s: s.right, set: (p) => patchSide('right', p), otherCh: s.left.ch, keyText: formatDeckKey(deckKeyR), channelStrip: s.channels[s.right.ch], patchChannelStrip: (v) => patchChannel(s.right.ch, v) };
  const channelControl = useRef<(c: DeskChannelControl) => void>(() => {});
  useEffect(() => { channelControl.current = (c) => { if (!disabled) patchChannel(c.index, c.patch); }; });
  useEffect(() => {
    const on = (e: Event) => channelControl.current((e as CustomEvent<DeskChannelControl>).detail);
    window.addEventListener(DESK_CHANNEL_EVENT, on);
    return () => window.removeEventListener(DESK_CHANNEL_EVENT, on);
  }, []);
  useDeckActionEvents(deckL);
  useDeckActionEvents(deckR);

  return (
    <div className="am-mixer" data-testid="mixer-desk">
      {djOpen ? (
        <DjView left={deckL} right={deckR} strips={{ L: s.channels[s.left.ch], R: s.channels[s.right.ch] }}
          patchStrip={(side, v) => patchChannel(side === 'L' ? s.left.ch : s.right.ch, v)} xfd={s.xfd} setXfd={setDjXfd} loadToDeck={loadToDeck}
          forDj={isHolder ? <ForDjList position={positionOf} /> : null}
          holderName={personLabel(webRTCManager.mainOutOwnerId, people)} onStopAll={() => { if (webRTCManager.isMainOutOwner) audioEngine.stop(); }} onClose={() => setDjOpen(false)} />
      ) : null}
      {/* Kopfleiste: Tempo, Tonart, Transport, Autoload, Controller ein/aus */}
      <div className="am-mxbar">
        <span className="am-lbl">Tempo</span>
        <div className="am-bpm">
          <button type="button" aria-label="Tempo minus" disabled={disabled} onClick={() => setBpm(bpm - 1)}>−</button>
          <output className="am-mono" aria-label="Tempo" title={curBpm !== bpm ? `Tempo-Map: ${curBpm.toFixed(1)} BPM an der Transportposition · Projekt ${bpm.toFixed(1)} BPM` : undefined}>{curBpm.toFixed(1)}</output>
          <button type="button" aria-label="Tempo plus" disabled={disabled} onClick={() => setBpm(bpm + 1)}>+</button>
        </div>
        <button type="button" className="am-btn" disabled={disabled} onClick={tap} title="Im Takt tippen">TAP</button>
        <span className="am-lbl">Tonart</span>
        <select className="am-sel" aria-label="Tonart" value={s.key} disabled={disabled || s.keyLock}
          title={s.keyLock ? 'TONART FIX ist an' : 'Tonart des Projekts'}
          onChange={(e) => update((prev) => ({ ...prev, key: e.target.value }))}>
          {KEYS.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <AmToggle on={s.keyLock} disabled={disabled} onClick={() => update((p) => ({ ...p, keyLock: !p.keyLock }))} title="Tonart fixieren">TONART FIX</AmToggle>
        <span className="am-lbl">Takt</span>
        <select className="am-sel" aria-label="Taktart" value={s.timeSig} disabled={disabled}
          title="Taktart des Projekts (Metronom, Taktzählung)"
          onChange={(e) => update((prev) => ({ ...prev, timeSig: sanitizeTimeSignature(e.target.value) }))}>
          {TIME_SIGNATURES.map((t) => <option key={t} value={t}>{t.replace('/', ' / ')}</option>)}
        </select>
        <TempoMapEditor map={s.tempoMap ?? []} bpm={bpm} timeSig={s.timeSig} disabled={disabled}
          onChange={(next) => update((prev) => {
            const { tempoMap: _old, ...rest } = prev;
            void _old;
            return { ...rest, ...tempoMapField(next) };
          })} />
        <button type="button" className="am-btn am-pri am-djopen" style={{ ['--c' as string]: 'var(--cue)' }} onClick={() => setDjOpen(true)} title="Zwei Decks im Vollbild: Wellenformen, Crossfader, Titelsuche">DJ-ANSICHT</button>
        {phone && !djOpen && createPortal(<button type="button" className="am am-djphone" onClick={() => setDjOpen(true)}>▶ DJ-Ansicht öffnen</button>, document.body)}
        <span className="am-hint">mixerMONK · 8 CH · 2 Bänke</span>
        <div className="am-ctltoggles" role="group" aria-label="Controller ein-/ausblenden">
          <AmToggle on={s.left.on} onClick={() => patchSide('left', { on: !s.left.on })} ariaLabel="Controller links" title="Controller links ein/aus">◧ L</AmToggle>
          <AmToggle on={s.right.on} onClick={() => patchSide('right', { on: !s.right.on })} ariaLabel="Controller rechts" title="Controller rechts ein/aus">R ◨</AmToggle>
        </div>
        <div role="group" aria-label="Transport" style={{ display: 'flex', gap: 6, marginLeft: 'auto', alignItems: 'center' }}>
          <button type="button" className={`am-btn ${playing ? 'am-pri' : ''}`} style={{ ['--c' as string]: 'var(--ok)' }} disabled={disabled}
            title={disabled ? 'Nur der mixerMONK-Halter steuert den Transport' : 'Transport starten'}
            onClick={() => { if (webRTCManager.isMainOutOwner) void audioEngine.play(); }}>▶ PLAY</button>
          <button type="button" className="am-btn" disabled={disabled}
            title={disabled ? 'Nur der mixerMONK-Halter steuert den Transport' : 'Transport stoppen'}
            onClick={() => { if (webRTCManager.isMainOutOwner) audioEngine.stop(); }}>■ STOP</button>
          <span aria-live="polite" className="am-mono" style={{ fontSize: 11, color: playing ? 'var(--ok)' : 'var(--dm)' }}>{playing ? 'LÄUFT' : 'HALT'}</span>
          {autoload ? (
            <>
              <span className="am-hint" title={`Autoload Kanal 1: ${autoload.name}`}>AUTOLOAD · {autoload.artist}</span>
              <button type="button" className="am-btn" title="Autoload entfernen" onClick={() => { clearAutoloadSong(); setAutoload(null); }}>✕</button>
            </>
          ) : (
            <button type="button" className="am-btn" disabled={!titles[0]}
              title={titles[0] ? `Kanal 1 als Autoload pinnen: ${titles[0].name}` : 'Erst ein Lied auf Kanal 1 laden'}
              onClick={() => {
                const t = titles[0];
                if (!t) return;
                const song: AutoloadSong = { url: t.url, name: t.name, artist: t.artist };
                saveAutoloadSong(song);
                setAutoload(song);
              }}>AUTOLOAD</button>
          )}
        </div>
      </div>

      {/* Signalweg-Leiste (V2_UI_VERKABELUNG §1): Ein Eintrag leuchtet, wenn die Stufe aktiv ist. */}
      <div className="am-mxchain" role="list" aria-label="Signalweg von den Quellen bis zum Main Out">
        <span className="am-mxchain-stg">Signalweg</span>
        {SIGNAL_CHAIN.filter((st) => st.plugins.length > 0).map((st) => (
          <span key={st.id} role="listitem" className="am-mxchain-stage" title={`Stufe ${st.label}`}>
            {st.plugins.map((p, i) => {
              const on = (moduleStates[p] || 'OFF') !== 'OFF';
              return (
                <React.Fragment key={p}>
                  {i > 0 && <span className="am-mxchain-arrow" aria-hidden="true">·</span>}
                  <button
                    type="button"
                    className={on ? 'am-on' : ''}
                    onClick={() => goTo(p)}
                    aria-label={`${p}${on ? ', aktiv' : ', aus'}`}
                    title={`${p} – ${on ? 'aktiv' : 'OFF'}`}
                  >
                    {p}
                  </button>
                </React.Fragment>
              );
            })}
          </span>
        ))}
        <span className="am-mxchain-arrow" aria-hidden="true">→</span>
        <span className={"am-mxchain-stage"} role="status" aria-label="Main Out"><span className={playing ? 'am-on' : ''} style={{ display: 'inline-block', width: 12, height: 12, borderRadius: '50%', backgroundColor: '#3ddc84' }} title="Main Out aktiv"></span></span>
      </div>

      <div className="am-desk am-desk3">
        {s.left.on && <DeckController {...deckL} />}

        <div className="am-center">
          {/* Sprungleiste + Locks */}
          <div className="am-unit am-rail">
            {([['EQ', 'eq'], ['DYN', 'dsp'], ['FX', 'effect'], ['PAN', 'spatial'], ['REC', 'record']] as const).map(([n, id]) => (
              <button key={id} type="button" className="am-rb" onClick={() => goTo(id)} title={`Zu ${id}MONK`}>{n}</button>
            ))}
            <button type="button" className={`am-ring ${s.fxLock ? '' : 'am-off'}`} style={{ ['--rc' as string]: '#ff9f43' }} aria-pressed={s.fxLock} disabled={disabled}
              title="FX LOCK: Makros ändern die Effekte nicht" onClick={() => update((p) => ({ ...p, fxLock: !p.fxLock }))}>FX<br />LOCK</button>
            <span className="am-ring" style={{ ['--rc' as string]: personColor(webRTCManager.mainOutOwnerId, people), display: 'grid', placeItems: 'center' }}
              title={`MIX LOCK: ${personLabel(webRTCManager.mainOutOwnerId, people)} hält den Mixer`}>MIX<br />LOCK</span>
          </div>

          {/* Master */}
          <div className="am-unit am-mcol">
            <span className="am-lbl">Master</span>
            <div className="am-mf">
              <AmFader big value={s.master} def={0.8} label="Main-Out LEVEL" onChange={applyMaster} disabled={disabled} />
              <AmMeter level={mvLevels.l} peak={mvLevels.peakL} />
              <AmMeter level={mvLevels.r} peak={mvLevels.peakR} />
            </div>
            <span className="am-hint am-mono">{Math.round(s.master * 100)} %</span>
            <div className="am-ab">
              <button type="button" disabled={disabled} title="Crossfader ganz auf A" onClick={() => update((p) => ({ ...p, xfd: 0 }), 'all')}>A</button>
              <button type="button" disabled={disabled} title="Crossfader ganz auf B" onClick={() => update((p) => ({ ...p, xfd: 1 }), 'all')}>B</button>
            </div>
          </div>

          {/* Kanalzüge der Bank */}
          <div className="am-chans">
            {idx.map((i) => {
              const src = chSrc[i];
              const owner = ownerOf(src);
              const canSync = !!owner && owner === webRTCManager.userId;
              return (
                <ChannelStrip
                  key={i}
                  i={i}
                  c={s.channels[i]}
                  level={levels[i]}
                  src={src}
                  inputs={inputs}
                  title={titles[i]}
                  loading={loading[i]}
                  onDropData={(e) => dropData(i, e)}
                  catalog={musicCatalog}
                  onInput={(v) => chooseInput(i, v)}
                  onTitle={(t) => loadTitle(i, t)}
                  onStop={() => { const t = chTracks[i]; if (t) audioEngine.stopDesk(t); }}
                  owner={personLabel(owner, people)}
                  mode={modeOfSrc(src)}
                  synced={isPluginSynced(src)}
                  canSync={canSync}
                  stopped={stopped[i]}
                  disabled={disabled}
                  onPatch={(p) => patchChannel(i, p)}
                  onCue={() => {
                    const next = !s.channels[i].cue;
                    patchChannel(i, { cue: next });
                    const t = chTracks[i];
                    if (t) audioEngine.setChannelPfl(t, next);
                  }}
                  onPlay={() => { const t = chTracks[i]; if (src === 'drop') void playPad(leadTitle()); else if (t) audioEngine.triggerDesk(t, 0.9); }}
                  onSync={() => setPluginSync(src, !isPluginSynced(src))}
                />
              );
            })}
          </div>

          {/* Bank + Makros */}
          <div className="am-unit am-bankcol">
            <span className="am-lbl">Bank</span>
            <div className="am-banksw" role="group" aria-label="Bank wählen">
              {(['A', 'B'] as const).map((b) => (
                <button key={b} type="button" className={s.bank === b ? 'am-on' : ''} aria-pressed={s.bank === b}
                  style={{ ['--bk' as string]: b === 'A' ? 'var(--cue)' : 'var(--warn)' }}
                  onClick={() => update((p) => ({ ...p, bank: b }))}>{b}<small>{b === 'A' ? '1–4' : '5–8'}</small></button>
              ))}
            </div>
            <div className="am-rowbtns am-chjump" aria-label="Kanäle 1–8">
              {chSrc.map((src, k) => (
                <button key={k} type="button" data-desk-drop={`ch:${k}`} style={{ ['--pc' as string]: src ? amColor(src) : '#5b6579' }} className={idx.includes(k) ? 'am-on' : ''}
                  title={`Kanal ${k + 1}: ${chNames[k]}`} onClick={() => update((p) => ({ ...p, bank: k < 4 ? 'A' : 'B' }))}>{k + 1}</button>
              ))}
            </div>
            <span className="am-lbl" style={{ marginTop: 4 }}>Makros</span>
            <div className="am-macros">
              <AmKnob size="l" gold value={s.macros.flt} min={-1} max={1} def={0} unit="flt" label="Macro 1" title="Macro 1: Filter über die Summe" disabled={disabled} onChange={(v) => update((p) => ({ ...p, macros: { ...p.macros, flt: v } }))} />
              <AmKnob size="l" gold value={s.macros.fx} def={0} unit="pct" label="Macro 2" title="Macro 2: alle Effekt-Returns lauter" disabled={disabled} onChange={(v) => update((p) => ({ ...p, macros: { ...p.macros, fx: v } }))} />
              <AmKnob size="l" value={s.macros.build} def={0} unit="pct" label="Macro 3" title="Macro 3: Build-up (Hochpass + Hall)" disabled={disabled} onChange={(v) => update((p) => ({ ...p, macros: { ...p.macros, build: v } }))} />
            </div>
          </div>

          {/* Crossfader */}
          <div className="am-xbar">
            <span className="am-lbl">Crossfader</span>
            <span className="am-ab">A</span>
            <AmHFader value={s.xfd} def={0.5} label="Crossfader A–B" disabled={disabled} onChange={(v) => update((p) => ({ ...p, xfd: v }), 'all')} />
            <span className="am-ab">B</span>
            {([['I', [0, 1, 2, 3], 'var(--cue)'], ['II', [4, 5, 6, 7], 'var(--warn)']] as const).map(([n, bank, col]) => {
              const lit = Math.round(bankLevel([...bank]) * 10);
              return (
                <div key={n} className="am-bankm" style={{ ['--bk' as string]: col }}>
                  <div className="am-hm">{Array.from({ length: 10 }, (_, k) => <i key={k} className={k < lit ? 'am-on' : ''} />)}</div>
                  <b>{n}</b>
                </div>
              );
            })}
            <AmSeg value={s.curve} label="Crossfader-Kurve" disabled={disabled} options={[['smooth', 'Weich'], ['cut', 'Hart']] as const}
              onChange={(v) => update((p) => ({ ...p, curve: v }), 'all')} />
          </div>
        </div>

        {s.right.on && <DeckController {...deckR} />}
      </div>
      <div className="am-shelf am">
        {isHolder && !djOpen ? <ForDjList position={positionOf} /> : null}
        <button type="button" className="am-btn" aria-expanded={shelf} onClick={() => setShelf(!shelf)}>{shelf ? '▾' : '▸'} Titel und Plugins auf die Kanäle ziehen</button>
        {shelf && !djOpen ? <TitleShelf disabled={disabled} loadedUrls={titles.map((t) => t?.url)}
          sources={{ channelOf: (id) => inputs.indexOf(id) + 1, isOn }}
          quick={[{ label: 'Deck 1', name: 'auf Deck 1 laden', load: (t) => loadToDeck('L', t) }, { label: 'Deck 2', name: 'auf Deck 2 laden', load: (t) => loadToDeck('R', t) }]} /> : null}
      </div>
    </div>
  );
});
