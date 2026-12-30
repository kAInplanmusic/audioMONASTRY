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
 * - 8 Kanäle in 2 Bänken (A = 1–4, B = 5–8), nur zum Mischen von Titeln
 *   (Betreiber 2026-12-30). Plugins liegen nie auf einem Kanal: der DJ übernimmt
 *   sie in der Leiste „Plugins“, dann sind sie im Main, egal was am Pult steht
 *   (src/core/mixer/deskInputs.ts, `PluginBar`).
 * - Controller links/rechts ein-/ausblendbar (0–2), Skins CDJ · Pads · Bibliothek.
 * - Nicht übernommen (Betreiber 2026-10-07: selten benutzt): Effekt-Tabelle,
 *   Szenen, Booth/Kopfhörer/Mic-Regler.
 * - Nur der Halter bedient das Pult. Der ganze Stand liegt in der Session
 *   (`writePluginSettings('mixer', …)`); wer übernimmt, startet damit – auch in
 *   der Audio-Engine. Wo die Engine eine Schnittstelle hat, wirkt der Regler
 *   sofort (Kanal-Gain/EQ/Pan/PFL, Master, Tempo, Transport, Pads, Steps).
 */
import { deskChannelGain } from '../../core/mixer/deskChannel';
import { buildMacroActive, MacroLatch, shouldApplyMacro } from '../../core/mixer/macroCurves';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDeviceLayout } from '../../hooks/useDeviceLayout';
import { webRTCManager } from '../../utils/WebRTCManager';
import { audioEngine } from '../../utils/audioEngine';
import { analyzeMusic } from '../../utils/audioAnalyzer';
import { setNowPlaying } from '../../core/visual/nowPlaying';
import { KEY_COMPAT_LABEL, camelotFromAnalysis, effectiveDeckKey, formatDeckKey, keyCompatibility } from '../../core/mixer/deckKey';
import { rateFromPitch } from '../../core/mixer/deckTempo';
import { DESK_TRACKS, type DeskTrack } from '../../types';
import { type MusicTrack } from '../../data/musicLibrary';
import { useMusicCatalog } from '../../data/musicCatalog';
import { type AutoloadSong, clearAutoloadSong, loadAutoloadSong, saveAutoloadSong } from '../../core/session/autoloadSong';
import { DESK_SOURCES, deskPlugins, isDeskSource, isPluginTaken, sanitizeInput, type DeskInput, type DeskPlugin, type DeskPlugins } from '../../core/mixer/deskInputs';
import { PluginBar } from './PluginBar';
import { pluginOwnerOf } from '../../core/session/pluginMode';
import { usePluginManager } from '../../context/PluginManagerContext';
import { onDeskLoadTitle } from '../../core/mixer/deskLoad';
import { forgetPad, playPad } from '../../utils/dropPlayer';
import { useDjDesk } from './useDjDesk';
import { ForDjList } from '../ForDjList';
import { mergeKnown, readPluginSettings, writePluginSettings } from '../../utils/pluginSettings';
import { useLivePluginSettings } from '../../hooks/useLivePluginSettings';
import { useModuleState } from '../../context/ModuleStateContext';
import { SIGNAL_CHAIN } from '../../plugins/signalChain';
import { personColor, personLabel, useSessionPeople } from '../../core/session/sessionPeople';
import { useMainLevel } from '../../core/audio/mainLevel';
import { AmFader, AmHFader, AmKnob, AmMeter, AmSeg, AmToggle } from '../am/amUi';
import { sanitizeMasterDeck } from '../../core/mixer/deckControls';
import { DESK_CHANNEL_EVENT, type DeskChannelControl } from '../../core/input/shortcuts';
import { DeckController, freshSide, mapTempoNow, useDeckActionEvents, type DeckControllerProps, type DeckSide, type DeckSkin, type PadPage } from './DeckControllers';
import { sanitizeLoop, sanitizeSavedLoops } from '../../core/mixer/deckLoops';
import { TIME_SIGNATURES, sanitizeTimeSignature, type TimeSignature } from '../../core/audio/live/V2Metronome';
import { sanitizeTempoMap, type TempoChange } from '../../core/audio/live/meter';
import { DjView } from './DjView';
import { TitleSelect, TitleShelf, uploadSongs } from './TitleShelf';
import { DESK_DROP_EVENT, type DeskDropTarget } from './deskDrag';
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
  /** '' = frei, 'title' = hier liegt ein Titel. */
  input: DeskInput;
  /** Der Titel selbst: wer den Mixer übernimmt oder etwas zurücknimmt, bekommt ihn wieder auf den Kanal. */
  title: MusicTrack | null;
}
interface DeskState {
  channels: DeskChannel[];
  /** Vom DJ übernommene Plugins samt Pegel. */
  plugins: DeskPlugins;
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

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'H'];
const KEYS = NOTES.flatMap((n) => [`${n}-Dur`, `${n}-Moll`]);
const SKINS: DeckSkin[] = ['cdj', 'pads', 'lib'];
const PAGES: PadPage[] = ['drop', 'drum', 'chord', 'voc'];

const freshChannel = (): DeskChannel => ({
  trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0, pan: 0, fader: 0.75, mute: false, solo: false, cue: false, xf: 'T', input: '', title: null,
});
const freshState = (): DeskState => ({
  channels: Array.from({ length: 8 }, freshChannel),
  plugins: deskPlugins({ plugins: {} }),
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

/** Gespeicherter Titel eines Kanals; `null` = keiner oder unbrauchbar. */
function sanitizeTitle(raw: unknown): MusicTrack | null {
  const t = raw as Partial<Record<keyof MusicTrack, unknown>> | null;
  if (!t || typeof t !== 'object' || typeof t.url !== 'string' || !t.url || typeof t.name !== 'string') return null;
  return { id: typeof t.id === 'string' ? t.id : t.url, name: t.name, artist: typeof t.artist === 'string' ? t.artist : '', url: t.url, ...(typeof t.bpm === 'number' ? { bpm: t.bpm } : {}) };
}

/** Gespeicherten Stand prüfen: nur bekannte Felder, richtige Typen. */
export function restoreState(saved: unknown): DeskState {
  const base = freshState();
  const desk = (saved as { desk?: Partial<DeskState> } | null)?.desk;
  if (!desk || typeof desk !== 'object') return base;
  const channels = Array.isArray(desk.channels)
    ? base.channels.map((c, i) => {
      const s = mergeKnown(c, desk.channels?.[i]);
      const input = sanitizeInput(s.input), title = input ? sanitizeTitle((desk.channels?.[i] as { title?: unknown } | null)?.title) : null;
      return { ...s, xf: (['A', 'T', 'B'] as Xf[]).includes(s.xf) ? s.xf : 'T', input: title ? input : '', title };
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
    plugins: deskPlugins(desk),
    channels,
  };
}

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

/** Titelkanal i in den V2-Kanalzug: dieselbe Rechnung wie der Backend-Main (`src/core/mixer/deskChannel.ts`). */
function pushChannel(s: DeskState, i: number): void {
  const c = s.channels[i], t = DESK_TRACKS[i];
  audioEngine.setChannelGain(t, c.input ? deskChannelGain(s, i) : 0);
  // DJ-Kanal-EQ (Betreiber 2026-12-15): Pult-Stand → V2-Kanalzug, wie Backend-Main.
  audioEngine.setChannelEqBands(t, c.low, c.mid, c.hi);
  audioEngine.setChannelFilter(t, c.filter);
  audioEngine.setChannelPan(t, c.pan);
  audioEngine.setChannelSend(t, c.send);
  // CUE folgt dem Stand (Undo, Halterwechsel), sonst leuchtet die Taste ohne Vorhören.
  const cue = c.cue && c.input !== '';
  if (audioEngine.getPflTracks().includes(t) !== cue) audioEngine.setChannelPfl(t, cue);
}
const pushAll = (s: DeskState): void => { for (let i = 0; i < 8; i += 1) pushChannel(s, i); };

/** Halter ist, wer es laut Server ist und wessen Engine es schon weiß; vorher nimmt sie keine Titel an. */
const holdsMixer = (): boolean => webRTCManager.isMainOutOwner && audioEngine.isMainHolderActive();
const goTo = (id: string) => document.getElementById(`rack-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

/* ------------------------------------------------------------------ */
/* Kanalzug                                                            */
/* ------------------------------------------------------------------ */

const notice = (text: string) => window.dispatchEvent(new CustomEvent(DECK_NOTICE_EVENT, { detail: text }));

/*
 * Pegel zeichnen sich allein neu. Im Pult selbst abonniert, zeichnete jedes Pegelbild alle Kanäle,
 * beide Decks und die ganze Titelliste neu; das nahm dem Ton auf schwachen Rechnern Rechenzeit.
 */
function ChannelMeter({ gain }: { gain: number }) {
  return <AmMeter level={Math.min(1, useMainLevel().level * gain)} />;
}

function BankMeter({ gain, ...bank }: { name: string; color: string; gain: number }) {
  return <BankLamps {...bank} lit={Math.round(Math.min(1, useMainLevel().level * gain) * 10)} />;
}

const BankLamps = React.memo(function BankLamps({ name, color, lit }: { name: string; color: string; lit: number }) {
  return (
    <div className="am-bankm" style={{ ['--bk' as string]: color }}>
      <div className="am-hm">{Array.from({ length: 10 }, (_, k) => <i key={k} className={k < lit ? 'am-on' : ''} />)}</div>
      <b>{name}</b>
    </div>
  );
});

/** Getrennte L/R-Meter am Master (echte Werte aus dem Mess-SAB des V2-Sinks). */
function MasterMeters() {
  const main = useMainLevel(), mv = audioEngine.readMeterValues();
  return (
    <>
      <AmMeter level={mv ? mv.peakL : main.level} peak={mv ? mv.peakHoldL : main.peak} />
      <AmMeter level={mv ? mv.peakR : main.level} peak={mv ? mv.peakHoldR : main.peak} />
    </>
  );
}

function ChannelStrip({ i, c, gain, title, loading, catalog, onDropData, onTitle, onClear, onStop, onPatch, onPlay, disabled }: {
  loading: boolean; onDropData: (e: React.DragEvent) => void;
  title: MusicTrack | null; catalog: MusicTrack[]; onTitle: (t: MusicTrack) => void; onClear: () => void; onStop: () => void;
  i: number; c: DeskChannel; gain: number;
  onPatch: (p: Partial<DeskChannel>) => void; onPlay: () => void; disabled: boolean;
}) {
  const n = i + 1;
  const free = c.input === '';
  return (
    <div className="am-cs" style={{ ['--c' as string]: free ? '#5b6579' : 'var(--cue)' }} data-channel={n} data-desk-drop={`ch:${i}`}
      onDragOver={(e) => { if (!disabled) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; e.currentTarget.classList.add('am-dropover'); } }}
      onDragLeave={(e) => e.currentTarget.classList.remove('am-dropover')}
      onDrop={(e) => { e.currentTarget.classList.remove('am-dropover'); onDropData(e); }}>
      <div className="am-chd">{n}{loading ? ' · lädt …' : ''}</div>
      <TitleSelect className="am-sel am-csin" aria-label={`Titel Kanal ${n}`} disabled={disabled} title={title} catalog={catalog} onTitle={onTitle} onClear={free ? undefined : onClear} />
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
      <button type="button" className={`am-cuebtn ${c.cue ? 'am-on' : ''}`} aria-pressed={c.cue} aria-label={`CUE Kanal ${n}${c.cue ? ' aktiv' : ''}`} title="Vorhören (Kopfhörer)" disabled={disabled || free} onClick={() => onPatch({ cue: !c.cue })}>CUE</button>
      <div className="am-fz">
        <ChannelMeter gain={gain} />
        <AmFader value={c.fader} def={0.75} label={`Kanalfader ${n}`} onChange={(v) => onPatch({ fader: v })} disabled={disabled} />
      </div>
      <div className="am-xf" role="group" aria-label={`Crossfader-Zuweisung Kanal ${n}`}>
        {([['A', 'A'], ['T', 'THRU'], ['B', 'B']] as [Xf, string][]).map(([v, l]) => (
          <button key={v} type="button" className={c.xf === v ? 'am-on' : ''} aria-pressed={c.xf === v} disabled={disabled} onClick={() => onPatch({ xf: v })}>{l}</button>
        ))}
      </div>
      <div className="am-pp">
        <button type="button" className="am-play" aria-label={`Kanal ${n} auf Main spielen`} title={title ? 'Titel spielen' : 'Erst einen Titel laden'} disabled={disabled || c.mute || !title} onClick={onPlay}>▶</button>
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
  const { moduleStates } = useModuleState();
  const { pluginLocks } = usePluginManager();

  const phone = useDeviceLayout().device === 'phone';
  const [isHolder, setIsHolder] = useState(holdsMixer);
  const [playing, setPlaying] = useState(() => audioEngine.getIsPlaying());
  const [bpm, setBpmState] = useState(() => audioEngine.getBpm());
  // TODO 2.6 I4-Rest: Tempo an der Transportposition (Tempo-Map); ohne Map = `bpm`.
  const [mapBpm, setMapBpm] = useState<number | null>(() => { const t = mapTempoNow(); return t?.mapped ? t.bpm : null; });
  const curBpm = mapBpm ?? bpm;
  const tapTimes = useRef<number[]>([]);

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
  const loadTitleRef = useRef<(i: number, t: MusicTrack) => { bus: DeskTrack; ready: Promise<boolean> }>(null!);
  const applyRef = useRef<() => void>(() => {});
  const [analysis, setAnalysis] = useState<Record<number, string>>({});
  // F3: erkannte Camelot-Tonart je Kanal (aus dem vorhandenen Analyseergebnis).
  const [camelots, setCamelots] = useState<Record<number, string>>({});

  /* ---- Stand ändern: Engine + Session ---- */
  const update = (fn: (prev: DeskState) => DeskState, push: 'all' | number | 'none' = 'none') => {
    const next = fn(sRef.current);
    sRef.current = next;
    setS(next);
    if (push === 'all') pushAll(next);
    else if (typeof push === 'number') pushChannel(next, push);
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
    if (holdsMixer()) applyRef.current();
  }, { section: 'desk' });

  // Halterwechsel, Transport und Tempo im UI-Takt nachziehen.
  const holderRef = useRef(false);
  useEffect(() => {
    const t = window.setInterval(() => {
      const now = holdsMixer();
      if (now && !holderRef.current) {
        const restored = restoreState(readPluginSettings('mixer'));
        sRef.current = restored;
        setS(restored);
        applyRef.current();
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
    // Nie einen hier geladenen Titel von Kanal 1 werfen (z. B. bei der Übernahme).
    if (titlesRef.current[0]) return;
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
  const idx = s.bank === 'A' ? [0, 1, 2, 3] : [4, 5, 6, 7];
  // Kanalpegel: Main-Pegel × Kanal-Anteil (bis die v2-Kette eigene Kanalpegel liefert).
  const gains = s.channels.map((c, i) => (c.input ? deskChannelGain(s, i) : 0));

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
   * Engine auf den Stand in `sRef` bringen (Undo, Übernahme des Mixers): fehlende Titel laden,
   * nicht mehr belegte Kanäle leeren.
   */
  const applyDesk = () => {
    pushAll(sRef.current);
    sRef.current.channels.forEach((c, i) => {
      const t = titlesRef.current[i];
      if (c.title) { if (c.title.url !== t?.url) loadTitle(i, c.title); }
      else if (t) { audioEngine.clearTitle(DESK_TRACKS[i]); setTitle(i, null); }
    });
  };
  const clearTitle = (i: number) => {
    patchChannel(i, { input: '', title: null, cue: false });
    applyDesk();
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
  const loadTitle = (i: number, t: MusicTrack): { bus: DeskTrack; ready: Promise<boolean> } => {
    const track = DESK_TRACKS[i];
    patchChannel(i, { input: 'title', title: sanitizeTitle(t) });
    setTitle(i, t);
    setBusy(i, true);
    const ready = audioEngine.loadTitle(track, t.url).then((ok) => { if (titlesRef.current[i]?.url === t.url) setBusy(i, false); return ok; }).catch((e: unknown) => {
      if (titlesRef.current[i]?.url === t.url) clearTitle(i);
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
    channel: (i) => { const c = sRef.current.channels[i]; return { fader: c.fader, track: DESK_TRACKS[i], gain: deskChannelGain(sRef.current, i), title: titlesRef.current[i] }; },
    masterChannel: () => (sRef.current.deckMaster === 'R' ? sRef.current.right.ch : sRef.current.deckMaster === 'L' ? sRef.current.left.ch : -1),
    setFader: (i, fader) => patchChannel(i, { fader }),
    takeDrop: () => { if (!isPluginTaken('drop', sRef.current.plugins.drop)) patchPlugin('drop', { taken: true }); },
  });
  // Vor allen anderen Effekten: Autoload läuft in demselben Durchgang, in dem der Halter wechselt.
  useLayoutEffect(() => { loadTitleRef.current = loadTitle; applyRef.current = applyDesk; });
  // Bibliothek, Aktionsmenü und Befehle legen Titel auf einen Pultkanal (ohne Angabe: der erste freie).
  useEffect(() => onDeskLoadTitle((req) => {
    if (!webRTCManager.isMainOutOwner) return 'Nur wer den Mixer hält, kann Titel laden.';
    const i = req.channel ?? sRef.current.channels.findIndex((c) => c.input === '');
    if (i < 0 || i > 7) return 'Kein Kanal frei – nimm erst einen Titel vom Pult.';
    return { channel: i, ...loadTitleRef.current(i, req.track) };
  }), []);
  // Was der DJ selbst hält oder an die KI gibt, ist gleich im Main; ausgeschaltet fällt die Übernahme weg.
  const wasOn = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const on = new Set<string>(DESK_SOURCES.filter((id) => (moduleStates[id] || 'OFF') !== 'OFF')), before = wasOn.current;
    wasOn.current = on;
    if (!isHolder) return;
    const plugins = { ...sRef.current.plugins };
    let changed = false;
    for (const id of DESK_SOURCES) {
      const mine = pluginOwnerOf(pluginLocks[id]) === webRTCManager.userId || Boolean(webRTCManager.delegationProof(id));
      const next = before.has(id) && !on.has(id) ? null : on.has(id) && mine ? plugins[id].taken ?? true : plugins[id].taken;
      if (next === plugins[id].taken) continue;
      plugins[id] = { ...plugins[id], taken: next }; changed = true;
    }
    // Ausschalten von dropMONK nimmt auch das zuletzt freigegebene Pad weg.
    if (before.has('drop') && !on.has('drop')) forgetPad();
    if (changed) { sRef.current = { ...sRef.current, plugins }; setS(sRef.current); }
    // `s.plugins`: auch nach einem älteren Stand vom Server gilt die Regel wieder.
  }, [moduleStates, pluginLocks, isHolder, s.plugins]);
  const patchPlugin = (id: keyof DeskPlugins, p: Partial<DeskPlugin>) => update((prev) => ({ ...prev, plugins: { ...prev.plugins, [id]: { ...prev.plugins[id], ...p } } }));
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
  const onAirBus = onAirCh >= 0 ? DESK_TRACKS[onAirCh] : undefined;
  useEffect(() => {
    setNowPlaying(onAirTrack ? { artist: onAirTrack.artist, title: onAirTrack.name, key: onAirKey, url: onAirTrack.url, deck: onAirDeck ?? undefined, bus: onAirBus } : null);
  }, [onAirTrack, onAirKey, onAirDeck, onAirBus]);

  /* ---- DJ-Ansicht ---- */
  const [djOpen, setDjOpen] = useState(false);
  /** Titel auf ein Deck: nie das andere Deck verdrängen, dann nimmt das Deck einen freien Kanal. */
  const loadToDeck = (side: 'L' | 'R', t: MusicTrack) => {
    if (disabled) return;
    const key = side === 'L' ? 'left' as const : 'right' as const;
    const other = sRef.current[side === 'L' ? 'right' : 'left'].ch;
    const cur = sRef.current.channels;
    let ch = sRef.current[key].ch;
    if (ch === other) {
      const free = cur.findIndex((c, i) => i !== other && !c.input);
      if (free < 0) return;
      ch = free;
    }
    // Neuer Titel: Cue, Hot Cues und Loop gehören zum alten.
    patchSide(key, { ch, cue: 0, cues: Array(8).fill(-1), loop: null, saved: [], pitch: 0 });
    loadTitle(ch, t);
  };
  /** Ziehen aufs Pult: Titel auf einen Kanal bzw. ein Deck. */
  const dropItem = (track: MusicTrack, target: DeskDropTarget) => {
    if (disabled) { notice('Nur wer den Mixer hält, legt etwas auf die Kanäle.'); return; }
    if ('deck' in target) loadToDeck(target.deck, track);
    else loadTitle(target.channel, track);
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
      notice(isDeskSource(module.id) ? 'Die Kanäle sind für Titel. Plugins übernimmst du in der Leiste „Plugins“.' : 'Auf einen Kanal gehört ein Titel.');
      return;
    }
    try {
      const s = JSON.parse(e.dataTransfer.getData('application/json')) as { id?: string; name?: string; artist?: string; url?: string };
      if (s.url && s.name) dropItem({ id: s.id ?? s.url, name: s.name, artist: s.artist ?? '', url: s.url }, { channel: i });
      else notice('Dieser Eintrag hat keine Audiodatei.');
    } catch { /* etwas anderes gezogen */ }
  };
  const dropRef = useRef(dropItem);
  useLayoutEffect(() => { dropRef.current = dropItem; });
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<{ track: MusicTrack; target: DeskDropTarget }>).detail; dropRef.current(d.track, d.target); };
    window.addEventListener(DESK_DROP_EVENT, on);
    return () => window.removeEventListener(DESK_DROP_EVENT, on);
  }, []);
  /** Der Crossfader der DJ-Ansicht blendet immer zwischen den beiden Decks. */
  const setDjXfd = (v: number) => update((prev) => ({
    ...prev, xfd: v,
    channels: prev.channels.map((c, i) => (i === prev.left.ch ? { ...c, xf: 'A' as Xf } : i === prev.right.ch ? { ...c, xf: 'B' as Xf } : c)),
  }), 'all');

  // G4: Tastatur-/MIDI-Deckaktionen unabhängig vom angezeigten Skin oder
  // ausgeblendeten Controller (halter-geprüft, schreiben in die Session).
  const deckShared = { masterDeck: s.deckMaster, setMasterDeck, titles, info: analysis, onLoad: loadTitle, bpm: curBpm, setBpm, playing, disabled, keyMatch };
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
              <MasterMeters />
            </div>
            <span className="am-hint am-mono">{Math.round(s.master * 100)} %</span>
            <div className="am-ab">
              <button type="button" disabled={disabled} title="Crossfader ganz auf A" onClick={() => update((p) => ({ ...p, xfd: 0 }), 'all')}>A</button>
              <button type="button" disabled={disabled} title="Crossfader ganz auf B" onClick={() => update((p) => ({ ...p, xfd: 1 }), 'all')}>B</button>
            </div>
          </div>

          {/* Kanalzüge der Bank */}
          <div className="am-chans">
            {idx.map((i) => (
              <ChannelStrip
                key={i}
                i={i}
                c={s.channels[i]}
                gain={gains[i]}
                title={titles[i]}
                loading={loading[i]}
                onDropData={(e) => dropData(i, e)}
                catalog={musicCatalog}
                onTitle={(t) => loadTitle(i, t)}
                onClear={() => clearTitle(i)}
                onStop={() => audioEngine.stopDesk(DESK_TRACKS[i])}
                disabled={disabled}
                onPatch={(p) => patchChannel(i, p)}
                onPlay={() => audioEngine.triggerDesk(DESK_TRACKS[i], 0.9)}
              />
            ))}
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
              {s.channels.map((c, k) => (
                <button key={k} type="button" data-desk-drop={`ch:${k}`} style={{ ['--pc' as string]: c.input ? 'var(--cue)' : '#5b6579' }} className={idx.includes(k) ? 'am-on' : ''}
                  title={`Kanal ${k + 1}: ${titles[k]?.name ?? 'frei'}`} onClick={() => update((p) => ({ ...p, bank: k < 4 ? 'A' : 'B' }))}>{k + 1}</button>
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
            <BankMeter name="I" color="var(--cue)" gain={Math.max(...gains.slice(0, 4))} />
            <BankMeter name="II" color="var(--warn)" gain={Math.max(...gains.slice(4))} />
            <AmSeg value={s.curve} label="Crossfader-Kurve" disabled={disabled} options={[['smooth', 'Weich'], ['cut', 'Hart']] as const}
              onChange={(v) => update((p) => ({ ...p, curve: v }), 'all')} />
          </div>
        </div>

        {s.right.on && <DeckController {...deckR} />}
      </div>
      <PluginBar plugins={s.plugins} modes={moduleStates} isHolder={isHolder} onPatch={patchPlugin} onPad={() => { void playPad(leadTitle()); }} />
      <div className="am-shelf am">
        {isHolder && !djOpen ? <ForDjList position={positionOf} /> : null}
        <button type="button" className="am-btn" aria-expanded={shelf} onClick={() => setShelf(!shelf)}>{shelf ? '▾' : '▸'} Titel auf die Kanäle ziehen</button>
        {shelf && !djOpen ? <TitleShelf disabled={disabled} loadedUrls={titles.map((t) => t?.url)}
          quick={[{ label: 'Deck 1', name: 'auf Deck 1 laden', load: (t) => loadToDeck('L', t) }, { label: 'Deck 2', name: 'auf Deck 2 laden', load: (t) => loadToDeck('R', t) }]} /> : null}
      </div>
    </div>
  );
});
