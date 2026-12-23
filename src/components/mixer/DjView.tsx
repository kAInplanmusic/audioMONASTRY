/**
 * DJ-Ansicht des mixerMONK: Vollbild mit zwei Decks, laufenden Wellenformen, Crossfader und Titelsuche.
 * Nur eine zweite Oberfläche: Stand, Rechte und Ton sind dieselben wie am Pult (Mixer-Session, Halter-Sperre).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { audioEngine } from '../../utils/audioEngine';
import { useMusicCatalog } from '../../data/musicCatalog';
import type { MusicTrack } from '../../data/musicLibrary';
import { setNativeViewport } from '../../hooks/useDeviceLayout';
import { AmFader, AmHFader, AmKnob } from '../am/amUi';
import { pitchPercent } from '../../core/mixer/deckTempo';
import { HotCueButtons, Jog, useDeckHandlers, useDeckStatus, type DeckControllerProps } from './DeckControllers';
import { DECK_COLOR, DeckWaveOverview, DeckWaveScroll } from './DeckWaves';

type Strip = { trim: number; hi: number; mid: number; low: number; filter: number; fader: number; cue: boolean };
export interface DjViewProps {
  left: DeckControllerProps; right: DeckControllerProps;
  strips: Record<'L' | 'R', Strip>;
  patchStrip: (side: 'L' | 'R', p: Partial<Strip>) => void;
  xfd: number; setXfd: (v: number) => void;
  loadToDeck: (side: 'L' | 'R', t: MusicTrack) => void;
  holderName: string;
  onStopAll: () => void;
  onClose: () => void;
}

const clockText = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

function DjDeck({ p, strip, patchStrip, onPick }: { p: DeckControllerProps; strip: Strip; patchStrip: (v: Partial<Strip>) => void; onPick: () => void }) {
  const { s, set, disabled, side } = p;
  const no = side === 'L' ? 1 : 2;
  const deck = audioEngine.getDeckPlayer(side);
  const { ready, playing, sec } = useDeckStatus(side);
  const h = useDeckHandlers(p);
  const title = p.titles[s.ch];
  const left = Math.max(0, deck.getState().duration - sec);
  const bpm = h.trackBpm ? h.trackBpm * (1 + pitchPercent(s.pitch) / 100) : 0;
  const off = disabled || !ready;
  const bend = (dir: number) => ({
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => { e.currentTarget.setPointerCapture?.(e.pointerId); if (!off) deck.nudge(dir * 0.03); },
    onPointerUp: () => deck.nudge(0), onPointerCancel: () => deck.nudge(0),
  });
  return (
    <section className={`dj-deck ${playing ? 'dj-run' : ''}`} style={{ ['--dc' as string]: DECK_COLOR[side] }} aria-label={`Deck ${no}`} data-testid={`dj-deck-${side}`}>
      <header>
        <b className="dj-no">{no}</b>
        <button type="button" className="dj-ttl" title="Zur Titelliste" aria-label={`Titel für Deck ${no} wählen`} onClick={onPick}><strong>{title?.name ?? 'Kein Titel'}</strong><small>{title ? (ready ? `${p.keyText ?? '–'} · Kanal ${s.ch + 1}` : 'lädt …') : 'antippen zum Auswählen'}</small></button>
        <div className="dj-time"><strong>{ready ? `−${clockText(left)}` : '–'}</strong><small>{bpm ? `${bpm.toFixed(1)} BPM` : '– BPM'}</small></div>
      </header>
      <DeckWaveOverview side={side} cues={s.cues} loop={s.loop} disabled={disabled} height={28} />
      <div className="dj-mid">
        <Jog bpm={bpm || p.bpm} playing={playing} disabled={off} color={DECK_COLOR[side]} deckPlayer={deck} scratch={s.scratch === true} />
        <div className="dj-vol"><AmFader value={strip.fader} def={0.75} label={`Lautstärke Deck ${no}`} disabled={disabled} onChange={(v) => patchStrip({ fader: v })} /></div>
      </div>
      <div className="dj-main">
        <button type="button" className="dj-cue" disabled={off} aria-label={`CUE Deck ${no}`} title="CUE: in Pause setzen, halten spielt an, im Spielen zurück zum Cue"
          onPointerDown={(e) => { e.currentTarget.setPointerCapture?.(e.pointerId); h.runCue('down'); }} onPointerUp={() => h.runCue('up')} onPointerCancel={() => h.runCue('up')}>CUE</button>
        <button type="button" className={`dj-play ${playing ? 'am-on' : ''}`} disabled={off} aria-pressed={playing} aria-label={playing ? `Deck ${no} anhalten` : `Deck ${no} abspielen`} onClick={h.playPause}>{playing ? '❚❚' : '▶'}</button>
        <button type="button" className="dj-sync" disabled={off} aria-label={`SYNC Deck ${no}`} title="Tempo und Takt an das andere Deck bzw. den Master angleichen" onClick={h.sync}>SYNC</button>
      </div>
      <div className="dj-pitch">
        <button type="button" disabled={off} aria-label={`Deck ${no} kurz bremsen`} title="Halten: kurz langsamer" {...bend(-1)}>−</button>
        <input type="range" min={-1} max={1} step={0.01} value={s.pitch} disabled={disabled} aria-label={`Tempo Deck ${no}, ±8 %`} onChange={(e) => h.handlers.tempo(Number(e.target.value))} />
        <button type="button" disabled={off} aria-label={`Deck ${no} kurz schieben`} title="Halten: kurz schneller" {...bend(1)}>+</button>
        <button type="button" className="dj-pct" disabled={disabled} title="Tempo auf 0 % stellen" onClick={() => h.handlers.tempo(0)}>{s.pitch >= 0 ? '+' : ''}{pitchPercent(s.pitch).toFixed(1)}%</button>
      </div>
      <div className="am-hotcues dj-cues" aria-label={`Hot Cues Deck ${no}`}><HotCueButtons s={s} set={set} disabled={off} hotCue={h.hotCue} /></div>
      <div className="am-hotcues dj-loops" aria-label={`Loops Deck ${no}`}>
        {[4, 8, 16].map((n) => <button key={n} type="button" disabled={off || !h.clock} title={`Loop über ${n} Beats`} onClick={() => h.autoLoopBeats(n)}>⟳{n}</button>)}
        <button type="button" disabled={off || !s.loop} className={s.loop?.on ? 'am-on' : ''} onClick={h.reloop}>{s.loop?.on ? 'EXIT' : 'LOOP'}</button>
        <button type="button" disabled={disabled} className={s.scratch ? 'am-on' : ''} aria-pressed={s.scratch === true} title="Teller oben drehen = Scratch" onClick={h.toggleScratch}>SCR</button>
      </div>
      <div className="dj-eq">
        {([['hi', 'Hi'], ['mid', 'Mid'], ['low', 'Low']] as const).map(([f, l]) => (
          <AmKnob key={f} size="s" gold value={strip[f]} min={-26} max={6} def={0} unit="db" label={l} title={`${l} Deck ${no}`} disabled={disabled} onChange={(v) => patchStrip({ [f]: v })} />
        ))}
        <AmKnob size="s" value={strip.filter} min={-1} max={1} def={0} unit="flt" label="Filter" title={`Filter Deck ${no}`} disabled={disabled} onChange={(v) => patchStrip({ filter: v })} />
      </div>
    </section>
  );
}

function DjBrowser({ left, right, loadToDeck, disabled }: Pick<DjViewProps, 'left' | 'right' | 'loadToDeck'> & { disabled: boolean }) {
  const catalog = useMusicCatalog();
  const [q, setQ] = useState('');
  const [byBpm, setByBpm] = useState(false);
  const list = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = catalog.filter((t) => { const hay = `${t.name} ${t.artist} ${t.bpm ? Math.round(t.bpm) : ''}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
    return (byBpm ? [...hit].sort((a, b) => (a.bpm ?? 999) - (b.bpm ?? 999)) : hit).slice(0, 300);
  }, [q, catalog, byBpm]);
  const on = [left.titles[left.s.ch]?.url, right.titles[right.s.ch]?.url];
  return (
    <section className="dj-lib" aria-label="Titel">
      <div className="dj-libbar">
        <input type="search" placeholder="Titel, Interpret oder BPM suchen" aria-label="Titel suchen" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="button" className={byBpm ? 'am-on' : ''} aria-pressed={byBpm} onClick={() => setByBpm(!byBpm)}>BPM ↑</button>
      </div>
      <ul>
        {list.map((t) => (
          <li key={t.id} className={on.includes(t.url) ? 'am-on' : ''} draggable={!disabled} onDragStart={(e) => e.dataTransfer.setData('text/x-am-title', t.url)}>
            <button type="button" className="dj-l1" disabled={disabled} aria-label={`${t.name} auf Deck 1 laden`} onClick={() => loadToDeck('L', t)}>1</button>
            <span className="dj-tn">{t.name}</span><span className="dj-bpm">{t.bpm ? Math.round(t.bpm) : '–'}</span>
            <button type="button" className="dj-l2" disabled={disabled} aria-label={`${t.name} auf Deck 2 laden`} onClick={() => loadToDeck('R', t)}>2</button>
          </li>
        ))}
        {list.length === 0 ? <li className="dj-none">Nichts gefunden.</li> : null}
      </ul>
    </section>
  );
}

export function DjView(p: DjViewProps) {
  const catalog = useMusicCatalog();
  const root = useRef<HTMLDivElement | null>(null);
  const disabled = p.left.disabled;
  useEffect(() => {
    setNativeViewport(true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    root.current?.focus();
    return () => { document.body.style.overflow = overflow; setNativeViewport(false); };
  }, []);
  // Am Handy liegt die Titelliste unter den Decks: hin beim Antippen des Titels, nach dem Laden zurück.
  const pick = () => root.current?.querySelector('.dj-lib')?.scrollIntoView({ block: 'end' });
  const load = (side: 'L' | 'R', t: MusicTrack) => { p.loadToDeck(side, t); root.current?.scrollTo({ top: 0 }); };
  const l = useDeckHandlers(p.left), r = useDeckHandlers(p.right);
  const drop = (side: 'L' | 'R') => ({
    onDragOver: (e: React.DragEvent) => { if (!disabled && e.dataTransfer.types.includes('text/x-am-title')) e.preventDefault(); },
    onDrop: (e: React.DragEvent) => { const t = catalog.find((x) => x.url === e.dataTransfer.getData('text/x-am-title')); if (t && !disabled) { e.preventDefault(); p.loadToDeck(side, t); } },
  });
  return createPortal(
    <div ref={root} className="am dj-view" role="dialog" aria-modal="true" aria-label="DJ-Ansicht" tabIndex={-1} onKeyDown={(e) => { if (e.key === 'Escape') p.onClose(); }}>
      <div className="dj-top">
        <button type="button" onClick={p.onClose} aria-label="DJ-Ansicht schließen">✕ Studio</button>
        <span className="dj-who" role="status">{disabled ? `${p.holderName} hält den Mixer – du schaust zu` : 'Du legst auf'}</span>
        <button type="button" className="dj-stop" disabled={disabled} onClick={p.onStopAll}>■ ALLES STOPP</button>
      </div>
      <div className="dj-waves">
        <DeckWaveScroll side="L" cues={p.left.s.cues} loop={p.left.s.loop} clock={l.clock} height={64} disabled={disabled} />
        <DeckWaveScroll side="R" cues={p.right.s.cues} loop={p.right.s.loop} clock={r.clock} height={64} disabled={disabled} />
      </div>
      <div className="dj-decks">
        <div {...drop('L')}><DjDeck p={p.left} strip={p.strips.L} patchStrip={(v) => p.patchStrip('L', v)} onPick={pick} /></div>
        <div {...drop('R')}><DjDeck p={p.right} strip={p.strips.R} patchStrip={(v) => p.patchStrip('R', v)} onPick={pick} /></div>
      </div>
      <div className="dj-xf"><b style={{ color: DECK_COLOR.L }}>1</b><AmHFader value={p.xfd} def={0.5} label="Crossfader Deck 1 – Deck 2" disabled={disabled} onChange={p.setXfd} /><b style={{ color: DECK_COLOR.R }}>2</b></div>
      <DjBrowser left={p.left} right={p.right} loadToDeck={load} disabled={disabled} />
    </div>, document.body);
}
