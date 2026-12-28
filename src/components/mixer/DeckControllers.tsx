/**
 * Controller links/rechts am mixerMONK – drei Skins nach den Vorlagen
 * =================================================================
 *   CDJ        public/uidesign/uimixercontroller1.jpg (CDJ-1500X: Bildschirm,
 *              Hot Cues, Jogwheel, CUE/PLAY, Tempo-Fader)
 *   Pads       public/uidesign/uimixercontroller2.jpg (DJS-1000: Bildschirm,
 *              6 Regler, Modus-Tasten, 16 Pads, 16 Step-Tasten)
 *   Bibliothek public/uidesign/uimixercontroller3.jpg (Titelliste mit Suche)
 *
 * Jede Seite hat ihren eigenen Ziel-Kanal (1–8) und ist ein-/ausblendbar
 * (0–2 Controller, auch zweimal derselbe Skin). Der Stand liegt im Mixer-Stand
 * der Session; bedienen darf nur der Mixer-Halter.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { type MusicTrack } from '../../data/musicLibrary';
import { useMusicCatalog } from '../../data/musicCatalog';
import { readMainLevel } from '../../core/audio/mainLevel';
import { AM_MODULE, AmKnob, AmSeg, amColor } from '../am/amUi';
import { SOURCE_CHANNEL, type SourcePluginId } from '../../plugins/sourceChannels';
import type { TrackType } from '../../types';
import { DESK_PAD_KNOBS, deskPadPatch, type DeskPadField } from '../../core/mixer/deskChannel';
import { deckBpm, pitchPercent, rateFromPitch } from '../../core/mixer/deckTempo';
import { cueButton, hotCueClear, hotCueClick, masterAfterStop, masterDeckSyncInput, planSync, pressMaster, syncInputFromTempo, type CueOp, type DeckId } from '../../core/mixer/deckControls';
import { DECK_NOTICE_EVENT, DECK_SHORTCUT_EVENT, DENIED_NOTICE, type ShortcutAction } from '../../core/input/shortcuts';
import { runDeckAction, type DeckActionHandlers } from '../../core/mixer/deckActions';
import { angleDelta, isJogTop, jogAngle, jogScratchRate, midiJog } from '../../core/mixer/jogScratch';
import { AUTO_LOOP_BEATS, BEAT_JUMP_BEATS, MAX_SAVED_LOOPS, autoLoop, deleteSavedLoop, loopAfterJump, loopDouble, loopHalve, loopIn, loopOut, quantizeToBeat, recallSavedLoop, reloopExit, sameLoop, saveLoop, type BeatClock, type SavedLoop, type SessionLoop } from '../../core/mixer/deckLoops';
import { TitleSelect } from './TitleShelf';
import { DeckWaveOverview, DeckWaveScroll } from './DeckWaves';
import { readProjectTimeSignature } from '../../core/session/projectTimeSignature';

export type DeckSkin = 'cdj' | 'pads' | 'lib';
export type PadPage = 'drop' | 'drum' | 'chord' | 'voc';

export interface DeckSide {
  on: boolean;
  skin: DeckSkin;
  /** Ziel-Kanal 0..7 */
  ch: number;
  /** Hot Cues A–H: Zeitpunkt in Sekunden oder -1 (leer). */
  cues: number[];
  /** Tempo-Fader -1..1 (= ±8 %). */
  pitch: number;
  /** CUE-Punkt im Titel (Sekunden). */
  cue: number;
  /** Aktiver Loop im Titel (Loop In/Out, an/aus) oder null. */
  loop: SessionLoop | null;
  /** Gespeicherte Loops (höchstens 8). */
  saved: SavedLoop[];
  /** Hot Cues beim Setzen auf den nächsten Beat quantisieren. */
  quant: boolean;
  /** Key Lock (Master Tempo) des Decks. */
  keyLock: boolean;
  /** G3: Slip-Mode – Hot Cue halten, Loop, Scratch laufen im Hintergrund weiter. */
  slip: boolean;
  /** E4/G3: Jog-Modus – an: Teller oben = Scratch, Außenring = Nudge; aus: nur Nudge. */
  scratch: boolean;
  page: PadPage;
  /** 16 Step-Tasten des Pad-Controllers. */
  steps: boolean[];
  /** 6 Regler über den Pads. */
  knobs: number[];
}

export const freshSide = (skin: DeckSkin, ch: number, on = true): DeckSide => ({
  on, skin, ch, cues: Array(8).fill(-1), pitch: 0, cue: 0, loop: null, saved: [], quant: false, keyLock: false, slip: false, scratch: false, page: 'drop', steps: Array(16).fill(false), knobs: Array(6).fill(0.5),
});

const PAD_PAGES: Record<PadPage, { name: string; src: SourcePluginId; labels: string[] }> = {
  drop: { name: 'DROPS', src: 'drop', labels: ['Sirene', 'Air Horn', 'Hey!', 'Riser', 'Impact', 'Rewind', 'Laser', 'Sub Drop', 'Loop 1', 'Loop 2', 'Loop 3', 'Loop 4', 'Loop 5', 'Loop 6', 'Loop 7', 'Loop 8'] },
  drum: { name: 'DRUMS', src: 'drumsampler', labels: ['BD', 'SD', 'CP', 'CH', 'OH', 'LT', 'HT', 'CY', 'BD+', 'SD+', 'CP+', 'CH+', 'OH+', 'LT+', 'HT+', 'CY+'] },
  chord: { name: 'AKKORD', src: 'instru', labels: ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'V/vi', 'I↑', 'II↑', 'III↑', 'IV↑', 'V↑', 'VI↑', 'VII↑', 'V/vi↑'] },
  voc: { name: 'VOX', src: 'voice', labels: ['A1', 'E1', 'I1', 'O1', 'U1', 'A2', 'E2', 'I2', 'O2', 'U2', 'A3', 'E3', 'I3', 'O3', 'U3', 'A4'] },
};
const PADCOL = ['#b26bff', '#c084fc', '#e879f9', '#f472b6', '#4ade80', '#38bdf8', '#3b82f6', '#60a5fa', '#facc15', '#a3e635', '#4ade80', '#22c55e', '#f87171', '#fb923c', '#f59e0b', '#fdba74'];
const STEPCOL = ['#c084fc', '#4ade80', '#facc15', '#f87171', '#a78bfa', '#38bdf8', '#fde047', '#fb7185'];

export interface DeckControllerProps {
  side: 'L' | 'R';
  s: DeckSide;
  set: (p: Partial<DeckSide>) => void;
  /** Eingang je Pultkanal: Plugin-Kennung oder '' (Titel/frei). */
  sources: string[];
  /** Anzeigename des Eingangs je Pultkanal („frei", „Titel", Plugin). */
  names: string[];
  /** Quellbus je Pultkanal; frei → null. */
  tracks: (TrackType | null)[];
  titles: (MusicTrack | null)[];
  info: Record<number, string>;
  /** F3: wirksame Tonart des Decks ("Am · 8A (+1)" oder "–"). */
  keyText?: string;
  /** F3: Verträglichkeit zum anderen Deck. */
  keyMatch?: string;
  onLoad: (ch: number, t: MusicTrack) => void;
  bpm: number;
  setBpm: (v: number) => void;
  playing: boolean;
  disabled: boolean;
  /** Pad-Regler 1–6: Kanalzug des Deck-Kanals (Trim, Hi, Mid, Low, Color/Filter, FX-Send) aus dem Pult-Stand. */
  channelStrip?: Partial<Record<DeskPadField, number>>;
  /** Schreibt in den Pult-Stand `desk.channels[ch]` (nur Halter; Session → Monitor und Backend-Main). */
  patchChannelStrip?: (patch: Partial<Record<DeskPadField, number>>) => void;
  /** E3: Tempo-Master-Deck aus der Mixer-Session (`desk.deckMaster`, nur Halter schreibt). */
  masterDeck?: DeckId | null;
  /** E3: setzt das Master-Deck (nur Halter; über das Pult in die Session). */
  setMasterDeck?: (m: DeckId | null) => void;
  /** E3: Kanal des anderen Decks (für dessen effektive BPM beim SYNC). */
  otherCh?: number;
}

const otherSide = (side: DeckId): DeckId => (side === 'L' ? 'R' : 'L');
const syncTitle = (p: DeckControllerProps) => (p.masterDeck && p.masterDeck !== p.side
  ? `SYNC: Deck folgt dem Master-Deck ${p.masterDeck}`
  : `SYNC: Deck auf ${p.bpm.toFixed(1)} BPM`);

/** E3: Uhr des anderen Decks (effektive BPM, Zeit ab erstem Beat) oder null. */
function deckClockOf(side: DeckId, ch: number | undefined, tracks: (TrackType | null)[], titles: (MusicTrack | null)[]) {
  if (ch === undefined || !titles[ch]?.name) return null;
  const player = audioEngine.getDeckPlayer(side);
  if (!player.hasVoice()) return null;
  const t = tracks[ch];
  const grid = t ? audioEngine.getBeatGrid(t) : null;
  const st = player.getState();
  return {
    trackBpm: grid && grid.bpm > 0 ? grid.bpm : titles[ch]?.bpm,
    rate: st.rate,
    position: player.getPosition(),
    firstBeatSec: grid && grid.sampleRate > 0 ? grid.firstBeatOffsetSamples / grid.sampleRate : 0,
    playing: st.playing,
  };
}

/* ------------------------------------------------------------------ */
/* Anzeigen                                                            */
/* ------------------------------------------------------------------ */

/** Laufende Wellenform (Verlauf des Main-Pegels) im Deck-Bildschirm. */
function ScopeStrip({ color, playing, height = 46 }: { color: string; playing: boolean; height?: number }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const hist: number[] = Array(160).fill(0);
    let id = 0;
    const draw = () => {
      if (cv.clientWidth < 4) return;
      const w = (cv.width = cv.clientWidth * devicePixelRatio);
      const h = (cv.height = cv.clientHeight * devicePixelRatio);
      const g = cv.getContext('2d');
      if (!g) return;
      hist.push(playing ? readMainLevel().raw : 0);
      hist.shift();
      g.clearRect(0, 0, w, h);
      const bw = w / hist.length;
      for (let i = 0; i < hist.length; i += 1) {
        const v = Math.max(0.02, hist[i]);
        const bh = v * h * 0.95;
        g.fillStyle = i > hist.length * 0.5 ? color : 'rgba(255,255,255,.75)';
        g.globalAlpha = i > hist.length * 0.5 ? 0.85 : 0.55;
        g.fillRect(i * bw, (h - bh) / 2, Math.max(1, bw - 0.5), bh);
      }
      g.globalAlpha = 1;
      g.fillStyle = '#ff4d4d';
      g.fillRect(w * 0.5, 0, 1.5 * devicePixelRatio, h);
    };
    draw();
    id = window.setInterval(draw, playing ? 60 : 500);
    return () => window.clearInterval(id);
  }, [color, playing]);
  return <canvas ref={ref} style={{ width: '100%', height, display: 'block' }} aria-hidden="true" />;
}

/** Teller berührt, aber so lange unbewegt: gilt als angehalten (ms). */
const JOG_STILL_MS = 60;

/** Jogwheel: dreht mit dem Transport, Ziehen schiebt das Tempo kurz an (Nudge). */
type JogDeck = { getPosition: () => number; nudge: (offset: number) => void; scratchStart: () => void; scratchRate: (rate: number) => void; scratchEnd: () => void };
export function Jog({ bpm, playing, disabled, color, deckPlayer, scratch = false }: { bpm: number; playing: boolean; disabled: boolean; color: string; deckPlayer: JogDeck; scratch?: boolean }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const nudgePos = useRef<{ x: number } | null>(null);
  // E4/G3: Scratch – Teller oben berührt; Rate folgt der Drehung, Loslassen stellt zurück.
  const scr = useRef<{ cx: number; cy: number; a: number; t: number } | null>(null);
  // Ruhende Hand: ohne Bewegung meldet der Browser nichts, die Rate bliebe stehen.
  const still = useRef(0);
  const watchStill = () => {
    window.clearTimeout(still.current);
    still.current = window.setTimeout(() => { if (scr.current) deckPlayer.scratchRate(0); }, JOG_STILL_MS);
  };
  useEffect(() => () => window.clearTimeout(still.current), []);
  const release = () => {
    window.clearTimeout(still.current);
    if (scr.current) { scr.current = null; deckPlayer.scratchEnd(); }
    if (nudgePos.current) { nudgePos.current = null; deckPlayer.nudge(0); }
  };
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    let raf = 0;
    let retry = 0;
    const draw = () => {
      if (cv.clientWidth < 20) { retry = window.setTimeout(draw, 500); return; }
      const s = (cv.width = cv.clientWidth * devicePixelRatio);
      cv.height = s;
      const g = cv.getContext('2d');
      if (!g) return;
      const c = s / 2;
      const ang = deckPlayer.getPosition() * (33.3 / 60) * Math.PI * 2;
      g.clearRect(0, 0, s, s);
      const ring = g.createRadialGradient(c, c, c * 0.2, c, c, c);
      ring.addColorStop(0, '#2a2f38'); ring.addColorStop(0.7, '#14171d'); ring.addColorStop(1, '#3a3f4a');
      g.fillStyle = ring; g.beginPath(); g.arc(c, c, c - 2, 0, Math.PI * 2); g.fill();
      for (let i = 0; i < 64; i += 1) {
        const a = ang + (i / 64) * Math.PI * 2;
        g.strokeStyle = i % 8 === 0 ? 'rgba(255,255,255,.4)' : 'rgba(255,255,255,.1)';
        g.lineWidth = devicePixelRatio;
        g.beginPath();
        g.moveTo(c + Math.cos(a) * c * 0.78, c + Math.sin(a) * c * 0.78);
        g.lineTo(c + Math.cos(a) * c * 0.92, c + Math.sin(a) * c * 0.92);
        g.stroke();
      }
      g.fillStyle = '#0b0d11'; g.beginPath(); g.arc(c, c, c * 0.42, 0, Math.PI * 2); g.fill();
      g.strokeStyle = color; g.lineWidth = 3 * devicePixelRatio;
      g.beginPath(); g.arc(c, c, c * 0.42, ang, ang + Math.PI * 1.2); g.stroke();
      g.fillStyle = '#d5e2fb'; g.font = `600 ${11 * devicePixelRatio}px "JetBrains Mono", monospace`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(bpm.toFixed(1), c, c);
      if (playing) raf = requestAnimationFrame(draw);
      else retry = window.setTimeout(draw, 200);
    };
    draw();
    return () => { cancelAnimationFrame(raf); window.clearTimeout(retry); };
  }, [bpm, playing, color, deckPlayer]);
  return (
    <div
      className="am-jog am-jog-s"
      title={scratch ? 'Jogwheel: Teller oben drehen = Scratch, Außenring ziehen = Nudge' : 'Jogwheel: ziehen schiebt das Tempo kurz an (Nudge)'}
      role="img"
      aria-label={`Jogwheel${scratch ? ' (Scratch)' : ''}, Tempo ${bpm.toFixed(1)}`}
      data-testid="deck-jog"
      onPointerDown={(e) => {
        if (disabled) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        const r = e.currentTarget.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (scratch && isJogTop(e.clientX, e.clientY, cx, cy, Math.min(r.width, r.height) / 2)) {
          scr.current = { cx, cy, a: jogAngle(e.clientX, e.clientY, cx, cy), t: e.timeStamp };
          deckPlayer.scratchStart();
          watchStill();
          return;
        }
        nudgePos.current = { x: e.clientX };
      }}
      onPointerMove={(e) => {
        const sc = scr.current;
        if (sc) {
          const a = jogAngle(e.clientX, e.clientY, sc.cx, sc.cy);
          const rate = jogScratchRate(angleDelta(sc.a, a), (e.timeStamp - sc.t) / 1000);
          if (rate !== null) { deckPlayer.scratchRate(rate); sc.a = a; sc.t = e.timeStamp; }
          watchStill();
          return;
        }
        if (!nudgePos.current) return;
        const d = Math.max(-1, Math.min(1, (e.clientX - nudgePos.current.x) / 120));
        deckPlayer.nudge(d * 0.04);
      }}
      onPointerUp={release}
      onPointerCancel={release}
    >
      <canvas ref={ref} />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Kopf eines Controllers                                              */
/* ------------------------------------------------------------------ */

function CtlHead({ side, s, set, sources, names, disabled }: Pick<DeckControllerProps, 'side' | 's' | 'set' | 'sources' | 'names' | 'disabled'>) {
  return (
    <div className="am-ctlhead">
      <span className="am-lbl">{side}</span>
      <AmSeg
        value={s.skin}
        label={`Controller ${side === 'L' ? 'links' : 'rechts'}: Skin`}
        disabled={disabled}
        options={[['cdj', 'CDJ'], ['pads', 'PADS'], ['lib', 'LIB']] as const}
        onChange={(v) => set({ skin: v })}
      />
      <select className="am-sel am-chsel" aria-label={`Controller ${side === 'L' ? 'links' : 'rechts'}: Kanal`} value={s.ch} disabled={disabled}
        onChange={(e) => set({ ch: Number(e.target.value) })} style={{ ['--c' as string]: amColor(sources[s.ch]) }}>
        {names.map((n, i) => <option key={i} value={i}>K{i + 1} {n}</option>)}
      </select>
      <button type="button" className="am-x" aria-label={`Controller ${side === 'L' ? 'links' : 'rechts'} ausblenden`} title="Controller ausblenden" onClick={() => set({ on: false })}>✕</button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Deck-Handler (Tasten, Tastatur K3, MIDI G4)                          */
/* ------------------------------------------------------------------ */

/**
 * Session-wirksame Deck-Handler einer Seite. Lesen den Player live
 * (`hasVoice`), damit sie auch außerhalb des CDJ-Skins stimmen; jeder Handler
 * wirkt nur für den Mixer-Halter (`disabled === false`).
 */
export function useDeckHandlers(p: DeckControllerProps) {
  const { s, set, tracks, titles, disabled } = p;
  const deckPlayer = audioEngine.getDeckPlayer(p.side);
  const ready = () => deckPlayer.hasVoice();
  const loadedTitle = titles[s.ch]?.name;
  const gridTrack = tracks[s.ch];
  const grid = loadedTitle && gridTrack ? audioEngine.getBeatGrid(gridTrack) : null;
  const trackBpm = grid && grid.bpm > 0 ? grid.bpm : titles[s.ch]?.bpm;
  const clock: BeatClock | null = trackBpm && trackBpm > 0
    ? { bpm: trackBpm, firstBeatSec: grid && grid.sampleRate > 0 ? grid.firstBeatOffsetSamples / grid.sampleRate : 0 }
    : null;

  // Loop-Tasten (G1): Logik in core/mixer/deckLoops.ts; Session ist die Quelle,
  // der Player bekommt den Bereich sofort (sample-genau in der Stimme).
  const putLoop = (next: SessionLoop | null) => {
    if (disabled || !ready() || sameLoop(next, s.loop)) return;
    deckPlayer.restoreLoop(next ? { start: next.start, end: next.end, enabled: next.on } : null);
    set({ loop: next });
  };

  // CUE wie am CDJ (Logik: core/mixer/deckControls.ts).
  const cuePreview = useRef(false);
  const jogTouching = useRef(false);
  const runCue = (event: 'down' | 'up') => {
    if (disabled) return;
    if (!ready()) {
      const t = tracks[s.ch];
      if (event === 'down' && t) audioEngine.triggerDesk(t, 0.9);
      return;
    }
    const res = cueButton(event, { playing: deckPlayer.getState().playing, previewing: cuePreview.current });
    cuePreview.current = res.previewing;
    res.ops.forEach((op: CueOp) => {
      if (op === 'setCue') {
        const at = deckPlayer.getPosition();
        deckPlayer.setCuePoint(at);
        if (Math.abs(at - s.cue) > 1e-3) set({ cue: at });
      } else if (op === 'play') audioEngine.deckPlay(p.side);
      else audioEngine.deckStopToCue(p.side);
    });
  };

  // G3: `event` nur von Tasten mit Halten (Slip); ohne Event = Antippen.
  const hotCue = (i: number, event?: 'down' | 'up') => {
    if (disabled) return;
    if (event === 'up') { if (ready()) deckPlayer.hotCueRelease(); return; }
    const raw = deckPlayer.getPosition();
    const at = s.quant && clock ? quantizeToBeat(raw, clock) : raw;
    const act = hotCueClick(s.cues, i, { loaded: ready(), position: at });
    if (act.kind === 'set') set({ cues: act.cues });
    else if (act.kind === 'jump') {
      if (event === 'down' && s.slip) deckPlayer.hotCueHold(act.position);
      else {
        putLoop(loopAfterJump(s.loop, act.position)); // mit gehaltenem Slip setzt der Player den Loop nur aus
        audioEngine.deckSeek(p.side, act.position);
      }
      if (!deckPlayer.getState().playing) audioEngine.deckPlay(p.side);
    }
  };
  const reloop = () => {
    if (disabled || !ready() || !s.loop || !(s.loop.end > s.loop.start)) return;
    const r = reloopExit(s.loop);
    putLoop(r.loop);
    if (r.seekTo !== null) audioEngine.deckSeek(p.side, r.seekTo);
  };
  const halve = () => putLoop(loopHalve(s.loop, trackBpm));
  const double = () => putLoop(loopDouble(s.loop, deckPlayer.getState().duration));
  const recall = (i: number) => {
    const next = recallSavedLoop(s.saved, i);
    if (!next || disabled || !ready()) return;
    putLoop(next);
    const pos = deckPlayer.getPosition();
    if (pos < next.start || pos >= next.end) audioEngine.deckSeek(p.side, next.start);
  };
  // PLAY/PAUSE wie die Taste: ohne gebundenes Deck der Main-Transport.
  const playPause = () => {
    if (disabled) return;
    if (!ready()) {
      if (p.playing) audioEngine.stop();
      else void audioEngine.play();
    } else if (deckPlayer.getState().playing) audioEngine.deckPause(p.side);
    else audioEngine.deckPlay(p.side);
  };
  // E3: MASTER-Taste – nur der Halter; Zustand in der Mixer-Session.
  const master = () => {
    if (disabled || !p.setMasterDeck) return;
    p.setMasterDeck(pressMaster(p.masterDeck ?? null, p.side));
  };
  const handlers: DeckActionHandlers = {
    hotCue: (i, event) => hotCue(i, event),
    loopIn: () => putLoop(loopIn(s.loop, deckPlayer.getPosition())),
    loopOut: () => { if (s.loop) putLoop(loopOut(s.loop, deckPlayer.getPosition())); },
    reloop,
    loopHalve: halve,
    loopDouble: double,
    cue: runCue,
    beatJump: (n) => { if (!disabled && ready() && trackBpm) audioEngine.deckBeatJump(p.side, n, trackBpm); },
    toggleQuantize: () => set({ quant: !s.quant }),
    tempo: (v) => { if (disabled) return; set({ pitch: v }); audioEngine.deckSetRate(p.side, rateFromPitch(v)); },
    playPause,
    keyLock: (on) => { if (on !== s.keyLock) set({ keyLock: on }); audioEngine.deckSetKeyLock(p.side, on); },
    slip: (on) => { if (on !== s.slip) set({ slip: on }); audioEngine.deckSetSlipMode(p.side, on); },
    jogTouch: (on) => {
      if (disabled || !ready()) return;
      jogTouching.current = on && s.scratch === true;
      if (jogTouching.current) deckPlayer.scratchStart();
      else { deckPlayer.scratchEnd(); deckPlayer.nudge(0); }
    },
    jog: (v) => {
      if (disabled || !ready()) return;
      const r = midiJog(v, jogTouching.current);
      if ('scratchRate' in r) deckPlayer.scratchRate(r.scratchRate);
      else deckPlayer.nudge(r.nudge);
    },
    master,
  };
  const toggleScratch = () => { if (!disabled) set({ scratch: !s.scratch }); };
  // SYNC (E3): Rate auf Master-BPM (geklemmt auf ±8 %), Phase auf den nächsten Takt.
  const sync = () => {
    if (disabled) return;
    // TODO 2.6 I4-Rest: Ziel ist das Master-Tempo an der Transportposition
    // (Tempo-Map); Phase relativ zur Eins des gültigen Segments.
    // E3: ist das andere Deck Master, folgt SYNC dessen effektiver BPM und Phase.
    // Ohne gewählten Master zählt das andere Deck, wenn es läuft (so mixt man zwei Titel).
    const other = deckClockOf(otherSide(p.side), p.otherCh, tracks, titles);
    const fromDeck = masterDeckSyncInput(p.side, p.masterDeck ?? (other?.playing ? otherSide(p.side) : null), other);
    const base = {
      trackBpm, masterBpm: p.bpm, grid,
      deckPosition: deckPlayer.getPosition(), deckPlaying: deckPlayer.getState().playing,
      masterSeconds: audioEngine.getTransportSeconds(), masterPlaying: p.playing,
      timeSignature: readProjectTimeSignature(),
    };
    const plan = planSync(fromDeck ? { ...base, ...fromDeck } : syncInputFromTempo(base, mapTempoNow()));
    if (!plan) return;
    audioEngine.deckSetRate(p.side, plan.rate);
    if (plan.seekTo !== null) audioEngine.deckSeek(p.side, plan.seekTo);
    set({ pitch: plan.pitch });
  };
  const autoLoopBeats = (n: number) => {
    if (clock) putLoop(autoLoop(deckPlayer.getPosition(), n, clock, deckPlayer.getState().duration) ?? s.loop);
  };
  return { putLoop, runCue, hotCue, reloop, halve, double, recall, playPause, sync, master, autoLoopBeats, handlers, toggleScratch, trackBpm, clock, grid };
}

/* Deck-Status (gebunden/läuft/Sekunde) für die Anzeige: der Player hat nur
   einen Positions-Callback; useDeckActionEvents verteilt ihn hierüber. */
const deckListeners: Record<'L' | 'R', Set<() => void>> = { L: new Set(), R: new Set() };
export function useDeckStatus(side: 'L' | 'R') {
  const deckPlayer = audioEngine.getDeckPlayer(side);
  const read = () => {
    const slip = deckPlayer.getSlipPosition?.() ?? null;
    return { ready: deckPlayer.hasVoice(), playing: deckPlayer.getState().playing, sec: Math.floor(deckPlayer.getPosition()), slipSec: slip === null ? -1 : Math.floor(slip) };
  };
  const [st, setSt] = useState(read);
  useEffect(() => {
    const fn = () => setSt((prev) => {
      const n = read();
      return n.ready === prev.ready && n.playing === prev.playing && n.sec === prev.sec && n.slipSec === prev.slipSec ? prev : n;
    });
    deckListeners[side].add(fn);
    fn();
    return () => { deckListeners[side].delete(fn); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side]);
  return st;
}

/**
 * Tastatur- und MIDI-Deckaktionen (K3/G4) für eine Seite. Liegt im immer
 * gemounteten MixerDesk, damit MIDI auch bei Pad-/Bibliotheks-Skin oder
 * ausgeblendetem Controller wirkt. Stellt außerdem Key Lock aus der Session
 * im Player her (auch nach Halterwechsel).
 */
/** TODO 2.6 I4-Rest: Tempo an der Transportposition (fehlt in Test-Attrappen → null). */
export function mapTempoNow(): { bpm: number; timeSig: unknown; segmentSeconds: number; mapped: boolean } | null {
  return (audioEngine as { getTransportTempoNow?: () => { bpm: number; timeSig: unknown; segmentSeconds: number; mapped: boolean } }).getTransportTempoNow?.() ?? null;
}

export function useDeckActionEvents(p: DeckControllerProps): void {
  const { handlers } = useDeckHandlers(p);
  const ref = useRef<(a: ShortcutAction) => void>(() => {});
  useEffect(() => {
    ref.current = (a) => {
      // K3: verweigerte Aktion (nicht Halter) sichtbar melden statt still ignorieren.
      if (p.disabled && 'side' in a && a.side === p.side && !(a.kind === 'hotCue' && a.event === 'up') && a.kind !== 'jog') {
        window.dispatchEvent(new CustomEvent(DECK_NOTICE_EVENT, { detail: DENIED_NOTICE }));
        return;
      }
      runDeckAction(a, p.side, p.disabled, handlers);
    };
  });
  useEffect(() => {
    const on = (e: Event) => ref.current((e as CustomEvent<ShortcutAction>).detail);
    window.addEventListener(DECK_SHORTCUT_EVENT, on);
    return () => window.removeEventListener(DECK_SHORTCUT_EVENT, on);
  }, []);
  // Deck an den Kanal binden – unabhängig vom Skin (D1): hörbar über die
  // Sample-Stimme des Kanals im V2-Sink. Lädt der Kanal noch, bindet
  // loadTrackSample das Deck nach dem Dekodieren nach.
  const { s, tracks, titles } = p;
  const deckPlayer = audioEngine.getDeckPlayer(p.side);
  const loadedTitle = titles[s.ch]?.name;
  const deckTrack = tracks[s.ch];
  const [deckReady, setDeckReady] = useState(() => deckPlayer.hasVoice());
  // E3: stoppt das Master-Deck und läuft das andere, wird das andere Master
  // (wie Pioneer). Nur der Halter schreibt; Prüfung bei jeder Deck-Meldung.
  const masterCheck = useRef<() => void>(() => {});
  useEffect(() => {
    masterCheck.current = () => {
      if (p.disabled || !p.setMasterDeck || p.masterDeck !== p.side) return;
      const isPlaying = (d: DeckId) => { const pl = audioEngine.getDeckPlayer(d); return pl.hasVoice() && pl.getState().playing; };
      const next = masterAfterStop(p.masterDeck, { L: isPlaying('L'), R: isPlaying('R') });
      if (next !== p.masterDeck) p.setMasterDeck(next);
    };
  });
  useEffect(() => {
    // Zuerst abonnieren, dann binden: Binden/Trennen meldet sich hierüber.
    const side = p.side;
    deckPlayer.setPositionChangeCallback(() => {
      setDeckReady(deckPlayer.hasVoice());
      deckListeners[side].forEach((fn) => fn());
      masterCheck.current();
    });
    return () => deckPlayer.setPositionChangeCallback(() => {});
  }, [deckPlayer, p.side]);
  useEffect(() => {
    audioEngine.bindDeck(p.side, loadedTitle ? deckTrack : null);
  }, [p.side, deckTrack, loadedTitle]);
  // D4: Rate, Cue, Hot Cues und Loop aus der Session im Player herstellen.
  useEffect(() => {
    if (!loadedTitle) return;
    const state = deckPlayer.getState();
    const wantRate = rateFromPitch(s.pitch);
    if (Math.abs(state.rate - wantRate) > 0.001) deckPlayer.setRate(wantRate);
    deckPlayer.setCuePoint(s.cue);
    s.cues.forEach((pos, i) => { if (pos >= 0 && i < 8) deckPlayer.setHotCue(i, pos, false); });
    const cur = state.currentLoop;
    const have: SessionLoop | null = cur ? { start: cur.start, end: cur.end, on: cur.enabled } : null;
    if (!sameLoop(have, s.loop)) deckPlayer.restoreLoop(s.loop ? { start: s.loop.start, end: s.loop.end, enabled: s.loop.on } : null);
  }, [s.cues, s.pitch, s.cue, s.loop, loadedTitle, deckPlayer, deckReady]);
  const keyLock = p.s.keyLock === true;
  useEffect(() => {
    const deck = audioEngine.getDeckPlayer(p.side);
    if (deck.getState().keyLock !== keyLock) audioEngine.deckSetKeyLock(p.side, keyLock);
  }, [p.side, keyLock]);
  // G3: Slip aus der Session (Halter schreibt) im Player herstellen.
  const slip = p.s.slip === true;
  useEffect(() => {
    const deck = audioEngine.getDeckPlayer(p.side);
    if ((deck.getState().slipMode === true) !== slip) audioEngine.deckSetSlipMode(p.side, slip);
  }, [p.side, slip]);
}

/* ------------------------------------------------------------------ */
/* Skins                                                               */
/* ------------------------------------------------------------------ */

type DeckButtonProps = Pick<DeckControllerProps, 's' | 'set' | 'disabled'>;

/**
 * Hot Cues A–H (CDJ- und Pad-Skin). Im Slip-Modus halten Pointer-Down/-Up den
 * Cue; Doppelklick löscht (deaktivierte Tasten feuern ohnehin keinen Klick).
 */
export function HotCueButtons({ s, set, disabled, hotCue }: DeckButtonProps & { hotCue: (i: number, event?: 'down' | 'up') => void }) {
  return (
    <>
        {'ABCDEFGH'.split('').map((l, i) => (
          <button key={l} type="button" disabled={disabled} className={s.cues[i] >= 0 ? 'am-on' : ''} style={{ ['--hc' as string]: PADCOL[i * 2] }}
            title={s.cues[i] >= 0 ? `Hot Cue ${l} anspielen (Doppelklick: löschen)` : `Hot Cue ${l} setzen`}
            onClick={s.slip ? undefined : () => hotCue(i)}
            onPointerDown={s.slip ? (e) => { e.currentTarget.setPointerCapture?.(e.pointerId); hotCue(i, 'down'); } : undefined}
            onPointerUp={s.slip ? () => hotCue(i, 'up') : undefined}
            onPointerCancel={s.slip ? () => hotCue(i, 'up') : undefined}
            onDoubleClick={() => { if (!disabled) set({ cues: hotCueClear(s.cues, i) }); }}>{l}</button>
        ))}
    </>
  );
}

/** Gespeicherte Loops (G1): SAVE plus Abruf-/Löschtasten, nur Mixer-Halter. */
function SavedLoopButtons({ s, set, disabled, deckReady, recall }: DeckButtonProps & { deckReady: boolean; recall: (i: number) => void }) {
  const loopSet = !!s.loop && s.loop.end > s.loop.start;
  return (
    <>
        <button type="button" disabled={disabled || !loopSet || s.saved.length >= MAX_SAVED_LOOPS}
          title="Aktuellen Loop speichern" onClick={() => { if (!disabled) { const n = saveLoop(s.saved, s.loop); if (n !== s.saved) set({ saved: n }); } }}>SAVE</button>
        {s.saved.map((l, i) => (
          <button key={`sl${i}`} type="button" disabled={disabled || !deckReady}
            className={s.loop && sameLoop(s.loop, { ...l, on: s.loop.on }) ? 'am-on' : ''}
            title={`Loop ${i + 1} abrufen (${l.start.toFixed(2)}–${l.end.toFixed(2)} s; Doppelklick: löschen)`}
            onClick={() => recall(i)}
            onDoubleClick={() => { if (!disabled) set({ saved: deleteSavedLoop(s.saved, i) }); }}>L{i + 1}</button>
        ))}
    </>
  );
}

/** CUE und PLAY/PAUSE eines Decks – in jedem Skin mit Transport dieselben Tasten. */
function DeckTransport({ disabled, playing, runCue, playPause }: { disabled: boolean; playing: boolean; runCue: (e: 'down' | 'up') => void; playPause: () => void }) {
  return (
    <>
      <button type="button" className="am-cdjround am-cue" disabled={disabled} title="CUE: in Pause setzen, halten spielt ab Cue, loslassen springt zurück; im Spielen zurück zum Cue und Pause"
        onPointerDown={(e) => { e.currentTarget.setPointerCapture?.(e.pointerId); runCue('down'); }}
        onPointerUp={() => runCue('up')}
        onPointerCancel={() => runCue('up')}
        onKeyDown={(e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); runCue('down'); } }}
        onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); runCue('up'); } }}>CUE</button>
      <button type="button" className={`am-cdjround am-play ${playing ? 'am-on' : ''}`} disabled={disabled} title="PLAY/PAUSE (Deck)"
        onClick={playPause}>▶/❚❚</button>
    </>
  );
}

function CdjSkin(p: DeckControllerProps) {
  const catalog = useMusicCatalog();
  const { s, set, sources, titles, info, bpm, playing, disabled } = p;
  const color = amColor(sources[s.ch]);
  const title = titles[s.ch]?.name ?? `${p.names[s.ch]} – kein Titel`;
  // Deck-Player für diese Seite (L/R)
  const deckPlayer = audioEngine.getDeckPlayer(p.side);
  const deckState = deckPlayer.getState();

  const { ready: deckReady, playing: deckPlaying, sec: deckSec, slipSec } = useDeckStatus(p.side);
  const shownPlaying = deckReady ? deckPlaying : playing;
  const secs = deckReady ? deckSec : audioEngine.getTransportSeconds();

  // Tasten, Tastatur und MIDI teilen dieselben halter-geprüften Handler.
  const { putLoop, runCue, hotCue, reloop, halve, double, recall, playPause, sync, master, autoLoopBeats, handlers, toggleScratch, trackBpm, clock } = useDeckHandlers(p);
  const isMaster = p.masterDeck === p.side;
  const shownDeckBpm = trackBpm ? deckBpm(trackBpm, deckState.rate) : 0;


  return (
    <>
      {/* Bildschirm und Info */}
      <div className="am-screen am-cdjscreen">
        <div className="am-ttl"><span>{s.ch + 1} · {title}</span><span>{isMaster ? <b data-testid={`deck-master-${p.side}`} style={{ color: '#fb923c', marginRight: 6 }}>MASTER</b> : null}{shownPlaying ? '▶' : '■'}</span></div>
        {deckReady
          ? <><DeckWaveScroll side={p.side} cues={s.cues} loop={s.loop} clock={clock} disabled={disabled} /><DeckWaveOverview side={p.side} cues={s.cues} loop={s.loop} disabled={disabled} height={22} /></>
          : <ScopeStrip color={color} playing={shownPlaying} height={54} />}
        <div className="am-cdjinfo">
          <div><span>PLAYER</span><b>{s.ch + 1}</b></div>
          <div><span>TEMPO</span><b>{s.pitch >= 0 ? '+' : ''}{pitchPercent(s.pitch).toFixed(1)}%</b></div>
          <div><span>DECK BPM</span><b>{shownDeckBpm > 0 ? shownDeckBpm.toFixed(1) : '–'}</b></div>
          <div><span>BPM</span><b>{bpm.toFixed(1)}</b></div>
          <div><span>TONART</span><b data-testid={`deck-key-${p.side}`} title={p.keyMatch}>{p.keyText ?? '–'}</b></div>
          <div><span>ZEIT</span><b>{Math.floor(secs / 60)}:{String(Math.floor(secs % 60)).padStart(2, '0')}</b>
            {slipSec >= 0 ? <small data-testid={`deck-slip-${p.side}`} title="Slip: hier geht es nach der Aktion weiter" style={{ opacity: 0.6, marginLeft: 4 }}>
              ↳{Math.floor(slipSec / 60)}:{String(slipSec % 60).padStart(2, '0')}</small> : null}</div>
        </div>
        <div className="am-hint" style={{ fontSize: 10 }}>{info[s.ch] ?? 'BPM/Tonart nach dem Laden'}{p.keyMatch ? <span data-testid={`deck-keymatch-${p.side}`}> · {p.keyMatch}</span> : null}</div>
      </div>
      
      {/* Hot Cues */}
      <div className="am-hotcues" aria-label="Hot Cues">
        <HotCueButtons s={s} set={set} disabled={disabled} hotCue={hotCue} />
      </div>
      
      {/* Loops, Beat Jump, Quantisieren */}
      <div className="am-hotcues am-loops" aria-label="Loops und Beat Jump">
        <button type="button" disabled={disabled || !deckReady} className={s.loop && !s.loop.on ? 'am-on' : ''} title="Loop In"
          onClick={() => putLoop(loopIn(s.loop, deckPlayer.getPosition()))}>IN</button>
        <button type="button" disabled={disabled || !deckReady || !s.loop} title="Loop Out (schaltet den Loop ein)"
          onClick={() => putLoop(loopOut(s.loop, deckPlayer.getPosition()))}>OUT</button>
        <button type="button" disabled={disabled || !deckReady || !s.loop || !(s.loop.end > s.loop.start)} className={s.loop?.on ? 'am-on' : ''}
          title={s.loop?.on ? 'Loop verlassen (Exit)' : 'Reloop: Loop einschalten und zum Anfang'}
          onClick={reloop}>{s.loop?.on ? 'EXIT' : 'RELOOP'}</button>
        {AUTO_LOOP_BEATS.map((n) => (
          <button key={`al${n}`} type="button" disabled={disabled || !deckReady || !clock} title={`Auto-Loop ${n} Beat${n > 1 ? 's' : ''}`}
            onClick={() => autoLoopBeats(n)}>{n}</button>
        ))}
        <button type="button" disabled={disabled || !deckReady || !s.loop || !(s.loop.end > s.loop.start)} title="Loop halbieren (min. 1/32 Beat)"
          onClick={halve}>½</button>
        <button type="button" disabled={disabled || !deckReady || !s.loop || !(s.loop.end > s.loop.start)} title="Loop verdoppeln (bis Titelende)"
          onClick={double}>×2</button>
        {BEAT_JUMP_BEATS.flatMap((n) => [-n, n]).sort((a, b) => a - b).map((n) => (
          <button key={`bj${n}`} type="button" disabled={disabled || !deckReady || !trackBpm} title={`Beat Jump ${n > 0 ? '+' : ''}${n}`}
            onClick={() => { if (trackBpm) audioEngine.deckBeatJump(p.side, n, trackBpm); }}>{n > 0 ? `+${n}` : n}</button>
        ))}
        <button type="button" disabled={disabled} className={s.quant ? 'am-on' : ''} aria-pressed={s.quant}
          title="Quantisieren: Hot Cues auf den nächsten Beat setzen" onClick={() => set({ quant: !s.quant })}>Q</button>
        <button type="button" disabled={disabled} className={s.slip ? 'am-on' : ''} aria-pressed={s.slip}
          title="Slip: Hot Cue halten, Loop und Scratch laufen im Hintergrund weiter" onClick={() => handlers.slip(!s.slip)}>SLIP</button>
        <button type="button" disabled={disabled} className={s.scratch ? 'am-on' : ''} aria-pressed={s.scratch === true}
          title="Jog-Modus: an = Teller oben scratcht, Außenring nudged; aus = nur Nudge" onClick={toggleScratch}>SCR</button>
      </div>

      {/* Gespeicherte Loops (G1): Session-Liste, nur Mixer-Halter */}
      <div className="am-hotcues am-loops" aria-label="Gespeicherte Loops">
        <SavedLoopButtons s={s} set={set} disabled={disabled} deckReady={deckReady} recall={recall} />
      </div>

      {/* Body mit CUE/PLAY, Jogwheel, Tempo */}
      <div className="am-cdjbody">
        <div className="am-cdjbtns">
          <DeckTransport disabled={disabled} playing={shownPlaying} runCue={runCue} playPause={playPause} />
        </div>
        <Jog bpm={shownDeckBpm || bpm} playing={deckReady && deckPlaying} disabled={disabled} color={color} deckPlayer={deckPlayer} scratch={s.scratch === true} />
        <div className="am-tempo">
          <span className="am-lbl">Tempo</span>
          <input type="range" min={-1} max={1} step={0.01} value={s.pitch} disabled={disabled} aria-label="Tempo-Fader ±8 %"
            // E2: Tempo-Fader stellt nur die Deck-Rate, nie die globale BPM
            onChange={(e) => handlers.tempo(Number(e.target.value))} />
        </div>
        <button type="button" className="am-cdjround am-sync" disabled={disabled} title={syncTitle(p)}
          onClick={sync}>SYNC</button>
        <button type="button" className={`am-cdjround am-sync${isMaster ? ' am-on' : ''}`} disabled={disabled} aria-pressed={isMaster}
          data-testid={`deck-master-btn-${p.side}`} title="MASTER: dieses Deck ist Tempo-Master (SYNC des anderen Decks folgt ihm)" onClick={master}>MASTER</button>
      </div>
      
      {/* Track-Auswahl */}
      <TitleSelect className="am-sel" disabled={disabled} title={titles[s.ch]} catalog={catalog} onTitle={(t) => p.onLoad(s.ch, t)}
        aria-label={`Track laden auf Kanal ${s.ch + 1} (${p.names[s.ch]})`} />
    </>
  );
}

function PadsSkin(p: DeckControllerProps) {
  const { s, set, disabled, bpm } = p;
  const page = PAD_PAGES[s.page];
  const padTrack = SOURCE_CHANNEL[page.src];
  const [hit, setHit] = useState(-1);
  const fire = (k: number) => {
    audioEngine.triggerEvent(padTrack, k > 7 ? 1 : 0.8);
    setHit(k);
    window.setTimeout(() => setHit(-1), 120);
  };
  // Deck-Steuerung über dieselben halter-geprüften Handler wie der CDJ-Skin.
  const { putLoop, runCue, playPause, hotCue, reloop, halve, double, recall, sync, master, autoLoopBeats, handlers, trackBpm, clock } = useDeckHandlers(p);
  const isMaster = p.masterDeck === p.side;
  const { ready: deckReady, playing: deckPlaying } = useDeckStatus(p.side);
  const deckPlayer = audioEngine.getDeckPlayer(p.side);
  const shownDeckBpm = trackBpm ? deckBpm(trackBpm, rateFromPitch(s.pitch)) : 0;
  const loopSet = !!s.loop && s.loop.end > s.loop.start;
  // Regler 1–6 = Kanalzug des Deck-Kanals (Betreiber 2026-12-15): schreiben `desk.channels[ch]`
  // (nur Halter, über das Pult) → lokaler Monitor und Backend-Main gleich. Die Deck-Rate
  // stellt nur der Tempo-Fader.
  const strip = p.channelStrip ?? {};
  return (
    <>
      <div className="am-screen am-padscreen">
        <div className="am-ttl"><span>PAD · {page.name} → {AM_MODULE[page.src]?.name ?? page.src}</span><span>{isMaster ? <b data-testid={`pad-master-${p.side}`} style={{ color: '#fb923c', marginRight: 6 }}>MASTER</b> : null}</span></div>
        <div className="am-padgrid">
          {page.labels.map((l, k) => <span key={k} style={{ color: PADCOL[k] }}>{l}</span>)}
        </div>
        <div className="am-cdjinfo">
          <div><span>TEMPO</span><b data-testid={`pad-tempo-${p.side}`}>{s.pitch >= 0 ? '+' : ''}{pitchPercent(s.pitch).toFixed(1)}%</b></div>
          <div><span>DECK BPM</span><b>{shownDeckBpm > 0 ? shownDeckBpm.toFixed(1) : '–'}</b></div>
          <div><span>BPM</span><b>{bpm.toFixed(1)}</b></div>
          <div><span>TONART</span><b data-testid={`pad-key-${p.side}`} title={p.keyMatch}>{p.keyText ?? '–'}</b></div>
        </div>
      </div>
      <div className="am-sixknobs">
        {DESK_PAD_KNOBS.map((k, i) => (
          <AmKnob key={k.field} size="xs" value={strip[k.field] ?? k.def} min={k.min} max={k.max} def={k.def} unit={k.unit}
            label={k.label} title={`Regler ${i + 1}: ${k.title}`} disabled={disabled || !p.patchChannelStrip}
            onChange={(v) => { const patch = deskPadPatch(i, v); if (patch) p.patchChannelStrip?.(patch); }} />
        ))}
      </div>
      <div className="am-padtransport"><DeckTransport disabled={disabled} playing={deckReady ? deckPlaying : p.playing} runCue={runCue} playPause={playPause} /></div>
      <div className="am-tempo">
        <span className="am-lbl">Tempo</span>
        <input type="range" min={-1} max={1} step={0.01} value={s.pitch} disabled={disabled} aria-label="Tempo-Fader ±8 %"
          // E2: Tempo-Fader stellt nur die Deck-Rate, nie die globale BPM (Pad-Regler sind der Kanalzug).
          onChange={(e) => handlers.tempo(Number(e.target.value))} />
      </div>
      <div className="am-hotcues" aria-label="Hot Cues (Pads)">
        <HotCueButtons s={s} set={set} disabled={disabled} hotCue={hotCue} />
      </div>
      <div className="am-hotcues am-loops" aria-label="Loops, Beat Jump und SYNC (Pads)">
        <button type="button" disabled={disabled || !deckReady} className={s.loop && !s.loop.on ? 'am-on' : ''} title="Loop In"
          onClick={() => handlers.loopIn()}>IN</button>
        <button type="button" disabled={disabled || !deckReady || !s.loop} title="Loop Out (schaltet den Loop ein)"
          onClick={() => putLoop(loopOut(s.loop, deckPlayer.getPosition()))}>OUT</button>
        <button type="button" disabled={disabled || !deckReady || !loopSet} className={s.loop?.on ? 'am-on' : ''}
          title={s.loop?.on ? 'Loop verlassen (Exit)' : 'Reloop'} onClick={reloop}>{s.loop?.on ? 'EXIT' : 'RE'}</button>
        {AUTO_LOOP_BEATS.map((n) => (
          <button key={`al${n}`} type="button" disabled={disabled || !deckReady || !clock} title={`Auto-Loop ${n} Beat${n > 1 ? 's' : ''}`}
            onClick={() => autoLoopBeats(n)}>{n}</button>
        ))}
        {BEAT_JUMP_BEATS.flatMap((n) => [-n, n]).sort((a, b) => a - b).map((n) => (
          <button key={`bj${n}`} type="button" disabled={disabled || !deckReady || !trackBpm} title={`Beat Jump ${n > 0 ? '+' : ''}${n}`}
            onClick={() => handlers.beatJump(n)}>{n > 0 ? `+${n}` : n}</button>
        ))}
        <button type="button" disabled={disabled || !deckReady || !loopSet} title="Loop halbieren (min. 1/32 Beat)" onClick={halve}>½</button>
        <button type="button" disabled={disabled || !deckReady || !loopSet} title="Loop verdoppeln (bis Titelende)" onClick={double}>×2</button>
        <button type="button" disabled={disabled} title={syncTitle(p)} onClick={sync}>SYNC</button>
        <button type="button" disabled={disabled} className={isMaster ? 'am-on' : ''} aria-pressed={isMaster}
          data-testid={`pad-master-btn-${p.side}`} title="MASTER: dieses Deck ist Tempo-Master" onClick={master}>MST</button>
      </div>
      {/* Gespeicherte Loops (G1) wie im CDJ-Skin: Session-Liste, nur Mixer-Halter */}
      <div className="am-hotcues am-loops" aria-label="Gespeicherte Loops (Pads)">
        <SavedLoopButtons s={s} set={set} disabled={disabled} deckReady={deckReady} recall={recall} />
      </div>
      <div className="am-padmodes">
        {(Object.keys(PAD_PAGES) as PadPage[]).map((k) => (
          <button key={k} type="button" className={s.page === k ? 'am-on' : ''} aria-pressed={s.page === k} onClick={() => set({ page: k })}>{PAD_PAGES[k].name}</button>
        ))}
      </div>
      <div className="am-pads am-pads-big" aria-label={`Pads: ${page.name}`}>
        {page.labels.map((l, k) => (
          <button key={k} type="button" className={`am-pad ${hit === k ? 'am-hit' : ''}`} style={{ ['--pc' as string]: PADCOL[k] }} disabled={disabled}
            title={`Pad ${k + 1}: ${l} (${page.name})`} onPointerDown={() => fire(k)}>{l}</button>
        ))}
      </div>
      <div className="am-steps" aria-label={`Step-Sequenz ${page.name}`}>
        {s.steps.map((on, i) => (
          <button key={i} type="button" className={on ? 'am-on' : ''} style={{ ['--sc' as string]: STEPCOL[i % 8] }} disabled={disabled}
            aria-pressed={on} aria-label={`Step ${i + 1}`}
            onClick={() => {
              const next = s.steps.map((x, k) => (k === i ? !x : x));
              set({ steps: next });
              audioEngine.setStep(padTrack, i, next[i]);
            }}>{i + 1}</button>
        ))}
      </div>
    </>
  );
}

function LibSkin(p: DeckControllerProps) {
  const catalog = useMusicCatalog();
  const { s, titles, disabled, onLoad } = p;
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return catalog.filter((x) => !t || x.name.toLowerCase().includes(t) || String(x.artist).toLowerCase().includes(t)).slice(0, 200);
  }, [q, catalog]);
  return (
    <>
      <input className="am-libq" placeholder="Suchen: Titel oder Interpret" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Bibliothek durchsuchen" />
      <div className="am-libl" role="listbox" aria-label={`Titel für Kanal ${s.ch + 1}`}>
        <div className="am-libh"><span>Track Title</span><span>Artist</span></div>
        {list.map((t) => {
          const loaded = titles[s.ch]?.id === t.id;
          return (
            <button key={t.id} type="button" role="option" aria-selected={loaded} className={loaded ? 'am-on' : ''} disabled={disabled}
              title={`Auf Kanal ${s.ch + 1} laden`} onClick={() => onLoad(s.ch, t)}>
              <span>{t.name}</span><span>{t.artist}</span>
            </button>
          );
        })}
        {list.length === 0 && <div className="am-hint" style={{ padding: 8 }}>Nichts gefunden.</div>}
      </div>
    </>
  );
}

export const DeckController = React.memo(function DeckController(p: DeckControllerProps) {
  const color = amColor(p.sources[p.s.ch]);
  return (
    <div className={`am-unit am-ctl am-ctl-${p.s.skin}`} style={{ ['--c' as string]: color }} data-testid={`deck-${p.side}`}>
      <CtlHead {...p} />
      {p.s.skin === 'cdj' ? <CdjSkin {...p} /> : p.s.skin === 'pads' ? <PadsSkin {...p} /> : <LibSkin {...p} />}
    </div>
  );
});