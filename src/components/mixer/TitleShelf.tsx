/** Titelliste am Pult und in der DJ-Ansicht: suchen, eigene Lieder hochladen, auf Kanäle oder Decks ziehen. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { refreshMusicCatalog, useMusicCatalog } from '../../data/musicCatalog';
import type { MusicTrack } from '../../data/musicLibrary';
import { SONG_ACCEPT, uploadSong } from '../../core/library/songUpload';
import { DESK_SOURCES } from '../../core/mixer/deskInputs';
import { AM_MODULE, amColor } from '../am/amUi';
import { startDeskDrag } from './deskDrag';

export interface TitleShelfProps {
  disabled: boolean;
  /** Schnelltasten je Zeile (links/rechts). */
  quick: readonly { label: string; name: string; load: (t: MusicTrack) => void }[];
  loadedUrls: readonly (string | undefined)[];
  /** Plugin-Ausgänge zum Ziehen (nur am Pult); liefert den Kanal 1–8 oder 0. */
  sources?: { channelOf: (id: string) => number; isOn: (id: string) => boolean };
}

/** Titel-Auswahlfeld: die ganze Liste steht erst drin, wenn man es öffnet (sechs Felder mal Hunderte Lieder bremsen sonst jedes Zeichnen). */
export function TitleSelect({ title, catalog, onTitle, ...rest }: { title: MusicTrack | null; catalog: readonly MusicTrack[]; onTitle: (t: MusicTrack) => void } & Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'title' | 'value' | 'onChange'>) {
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const list = open ? catalog : [];
  return (
    <select {...rest} title={title ? `${title.artist} – ${title.name}` : 'Titel aus der Bibliothek laden'} value={title?.url ?? ''}
      onPointerDown={show} onFocus={show} onBlur={() => setOpen(false)}
      onChange={(e) => { const t = catalog.find((x) => x.url === e.target.value); if (t) onTitle(t); }}>
      <option value="">+ Titel laden</option>
      {title && !list.some((t) => t.url === title.url) ? <option value={title.url}>{title.name}</option> : null}
      {list.map((t) => <option key={t.id} value={t.url}>{t.name}</option>)}
    </select>
  );
}

const PAGE = 120;

/** Lädt Dateien nacheinander hoch und meldet den Stand als Text. */
export async function uploadSongs(files: readonly File[], say: (text: string, busy: boolean) => void): Promise<MusicTrack[]> {
  const done: MusicTrack[] = [], failed: string[] = [];
  for (const [i, file] of files.entries()) {
    const head = files.length > 1 ? `${i + 1}/${files.length} · ` : '';
    say(`${head}${file.name} wird hochgeladen …`, true);
    try { done.push(await uploadSong(file, (p) => say(`${head}${file.name}: ${p} %`, true))); }
    catch (e) { failed.push(`${file.name}: ${(e as Error).message}`); }
  }
  if (done.length) await refreshMusicCatalog(true);
  say([done.length ? `${done.length === 1 ? `„${done[0].name}“ ist` : `${done.length} Lieder sind`} in der Liste.` : '', ...failed.map((f) => `Nicht hochgeladen – ${f}`)].filter(Boolean).join(' '), false);
  return done;
}

export function TitleShelf({ disabled, quick, loadedUrls, sources }: TitleShelfProps) {
  const catalog = useMusicCatalog();
  const [q, setQ] = useState('');
  const [byBpm, setByBpm] = useState(false);
  const [own, setOwn] = useState(false);
  const [state, setState] = useState<{ text: string; busy: boolean }>({ text: '', busy: false });
  const input = useRef<HTMLInputElement | null>(null);
  // Lieder der anderen auftauchen lassen, ohne die Seite neu zu laden.
  useEffect(() => {
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') void refreshMusicCatalog(true); }, 120_000);
    return () => window.clearInterval(id);
  }, []);
  const list = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = catalog.filter((t) => {
      if (own && !t.own) return false;
      const hay = `${t.name} ${t.artist} ${t.bpm ? Math.round(t.bpm) : ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    return byBpm ? [...hit].sort((a, b) => (a.bpm ?? 999) - (b.bpm ?? 999)) : hit;
  }, [q, catalog, byBpm, own]);
  const upload = (files: FileList | null) => {
    const picked = Array.from(files ?? []);
    if (input.current) input.current.value = '';
    if (picked.length && !state.busy) void uploadSongs(picked, (text, busy) => setState({ text, busy }));
  };
  const [limit, setLimit] = useState(PAGE);
  const [first, last] = quick;
  const loadButton = (b: (typeof quick)[number] | undefined, cls: string, t: MusicTrack) => (b
    ? <button type="button" className={cls} disabled={disabled} aria-label={`${t.name} ${b.name}`} title={b.name} onClick={() => b.load(t)}>{b.label}</button> : null);
  return (
    <section className="dj-lib" aria-label="Titel"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); e.stopPropagation(); upload(e.dataTransfer.files); } }}>
      {sources ? (
        <div className="dj-src" role="group" aria-label="Plugin-Ausgänge auf einen Kanal ziehen">
          <span className="am-lbl">Plugins</span>
          {DESK_SOURCES.map((id) => {
            const ch = sources.channelOf(id), name = AM_MODULE[id]?.name ?? id;
            return (
              <span key={id} className={`dj-chip ${sources.isOn(id) ? 'am-on' : ''}`} style={{ ['--c' as string]: amColor(id) }}
                title={`${name}: auf einen Kanal ziehen${sources.isOn(id) ? '' : ' (ist noch aus)'}`}
                onPointerDown={disabled ? undefined : (e) => startDeskDrag(e, { kind: 'source', id }, name)}>{name}{ch ? <b>K{ch}</b> : null}</span>
            );
          })}
        </div>
      ) : null}
      <div className="dj-libbar">
        <input type="search" placeholder="Titel, Interpret oder BPM suchen" aria-label="Titel suchen" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="button" className={byBpm ? 'am-on' : ''} aria-pressed={byBpm} onClick={() => setByBpm(!byBpm)}>BPM ↑</button>
        <button type="button" className={own ? 'am-on' : ''} aria-pressed={own} title="Nur selbst hochgeladene Lieder zeigen" onClick={() => setOwn(!own)}>Eigene</button>
        <button type="button" className="dj-up" disabled={state.busy} title="Eigene Lieder hochladen (mehrere möglich, je bis 100 MB)" onClick={() => input.current?.click()}>＋ Hochladen</button>
        <input ref={input} type="file" hidden multiple accept={SONG_ACCEPT} aria-label="Lieder zum Hochladen wählen" onChange={(e) => upload(e.target.files)} />
      </div>
      {state.text ? <p className="dj-upstate" role="status">{state.text}</p> : null}
      <ul>
        {list.slice(0, limit).map((t) => (
          <li key={t.id} className={loadedUrls.includes(t.url) ? 'am-on' : ''} title={disabled ? 'Nur wer den Mixer hält, legt Titel auf' : 'Auf einen Kanal oder ein Deck ziehen (am Handy kurz halten)'}
            onPointerDown={disabled ? undefined : (e) => startDeskDrag(e, { kind: 'title', track: t }, t.name)}>
            {loadButton(first, 'dj-l1', t)}
            <span className="dj-tn">{t.name}</span>
            <span className="dj-bpm">{t.duration ? `${Math.floor(t.duration / 60)}:${String(Math.floor(t.duration % 60)).padStart(2, '0')}` : ''}</span>
            <span className="dj-bpm">{t.bpm ? Math.round(t.bpm) : '–'}</span>
            {loadButton(last, 'dj-l2', t)}
          </li>
        ))}
        {list.length > limit ? <li className="dj-none"><button type="button" onClick={() => setLimit(limit + PAGE)}>Weitere {Math.min(PAGE, list.length - limit)} von {list.length} zeigen</button></li> : null}
        {list.length === 0 ? <li className="dj-none">{own ? 'Noch keine eigenen Lieder. Mit „Hochladen“ kommen sie in die Liste.' : 'Nichts gefunden.'}</li> : null}
      </ul>
    </section>
  );
}
