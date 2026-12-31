import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePluginState } from '../hooks/usePluginState';
import { controlBus } from '../core/events/ControlBus';
import { isPluginSettingsHolder, mergeKnown, readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { useSamples } from '../context/SampleContext';
import { webRTCManager } from '../utils/WebRTCManager';
import type { AudioSample } from '../data/samples';
import { AmCard, AmKnob } from './am/amUi';
import { AiRoleBadge, useAiFunctionAvailability } from '../hooks/useAiRoleStatus';
import { MAX_SONG_TEXT_CHARS, isSongLyrics } from '../../shared/songText';
import { friendlyAiError } from '../utils/friendlyAiError';

const STYLE_PRESETS = ['dark techno', 'minimal techno', 'melodic techno', 'tech house', 'ambient', 'breaks', 'acid'];
const DURATIONS = [30, 60, 90, 120, 150]; // die Song-Karte schafft sicher 2:30 min (YUE2_MAX_SECONDS)
const nearestDuration = (seconds: number) => DURATIONS.reduce((best, d) => (Math.abs(d - seconds) < Math.abs(best - seconds) ? d : best));
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/**
 * songMONK – AI-Song-Generator (Suno-artig) · Rack-Modul
 * Zwei Felder (Betreiber 2026-12-31): Beschreibung und „Text oder Anweisungen“ (shared/songText.ts).
 * =====================================================
 * Vorlage public/uidesign/uiübersichtapp, Zeile 03: links Stil, Mitte Prompt +
 * Spur mit Playhead, rechts Playlist (erzeugte Songs aus biblioMONK).
 * Server-Endpoint `POST /api/song/generate` (Runtime-first, HF-Fallback).
 */
export const SongMonkTerminal = React.memo(function SongMonkTerminal() {
  const aiAvail = useAiFunctionAvailability('song');
  const { lockStatus } = usePluginState('song', 'PRO');
  const { samples, addSample } = useSamples();

  // Beständige Plugins: Einstiegsstand = letzter Prompt/Stil/Tempo/Länge.
  const [saved] = useState(() => mergeKnown({ prompt: 'Dark warehouse techno mit treibendem Bass und hypnotischen Vocals', text: '', style: 'dark techno', bpm: 128, duration: 120 }, readPluginSettings('song')));
  const [prompt, setPrompt] = useState(saved.prompt);
  const [text, setText] = useState(saved.text);
  const [style, setStyle] = useState(saved.style);
  const [bpm, setBpm] = useState(saved.bpm);
  const [duration, setDuration] = useState(() => nearestDuration(saved.duration));
  useEffect(() => {
    writePluginSettings('song', { prompt, text, style, bpm, duration });
  }, [prompt, text, style, bpm, duration]);
  useLivePluginSettings('song', (raw) => {
    const next = mergeKnown({ prompt, text, style, bpm, duration }, raw);
    setPrompt(next.prompt); setText(next.text); setStyle(next.style); setBpm(next.bpm); setDuration(nearestDuration(next.duration));
  });
  const [busy, setBusy] = useState<'' | 'text' | 'song'>('');
  /** Von der KI geschriebener Text des letzten Songs; das Eingabefeld bleibt, wie es ist. */
  const [sung, setSung] = useState('');
  const generationPending=useRef(false);
  const [log, setLog] = useState<string[]>([]);

  // Vorschau einer erzeugten Datei (Playhead in der Spur).
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);

  const pushLog = useCallback((line: string) => {
    setLog(prev => [...prev.slice(-9), line]);
  }, []);

  const stopPreview = useCallback(() => {
    audioRef.current?.pause();
    audioRef.current = null;
    setPlayingId(null);
    setProgress(0);
  }, []);

  useEffect(() => () => { audioRef.current?.pause(); }, []);

  const playUrl = useCallback((id: string, url: string) => {
    audioRef.current?.pause();
    try {
      const audio = new Audio(url);
      audio.volume = 0.9;
      audio.addEventListener('timeupdate', () => {
        if (audio.duration > 0) setProgress(audio.currentTime / audio.duration);
      });
      audio.addEventListener('ended', () => {
        if (audioRef.current === audio) { audioRef.current = null; setPlayingId(null); setProgress(0); }
      });
      audioRef.current = audio;
      setPlayingId(id);
      setProgress(0);
      void audio.play().catch(() => { /* Autoplay-Block ignorieren */ });
    } catch { /* Audio nur im Browser verfügbar */ }
  }, []);

  const saveGeneratedSong = useCallback((audio: Blob, requestedPrompt: string) => {
    const url = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(audio)
      : undefined;
    if (!url) throw new Error('Blob-URL nicht verfügbar');

    const sample: AudioSample = {
      id: `song-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: `songMONK ${style || 'Track'} ${new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`,
      category: 'mids',
      type: 'Song',
      url,
      description: `AI-Song: ${requestedPrompt.trim()}`,
      tags: ['songmonk', 'ai', style.trim().slice(0, 20)],
      parameters: { frequency: 0 },
    };
    // Hörprobe nur hier; auf Main kommt der Song erst, wenn der DJ ihn auflegt.
    playUrl(sample.id, url);
    void Promise.resolve(addSample(sample, 'song')).then((failed) => {
      if (failed) stopPreview();
      pushLog(failed ? `✗ ${failed}` : `✓ „${sample.name}“ liegt in der Bibliothek und beim DJ.`);
    });
  }, [addSample, playUrl, pushLog, stopPreview, style]);

  useEffect(() => controlBus.on<{ audio: Blob; prompt: string }>('monk:song-result', result => {
    if (!isPluginSettingsHolder('song') || !result?.audio?.size || typeof result.prompt !== 'string') return;
    try { saveGeneratedSong(result.audio, result.prompt); }
    catch (err) { pushLog(`✗ ${err instanceof Error ? err.message : String(err)}`); }
  }), [pushLog, saveGeneratedSong]);

  const request = useCallback((path: string, description: string, words: string) => fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: description.trim(), text: words.trim() || undefined, style, bpm: Number(bpm) || 128, durationSeconds: duration }),
  }).then(async (resp) => {
    if (resp.ok) return resp;
    const detail = await resp.text().catch(() => '');
    if (detail.includes('NO_LYRICS')) throw new Error('Die KI konnte gerade keinen Liedtext schreiben. Du kannst selbst einen Text eintragen.');
    throw new Error(`Song-API HTTP ${resp.status}: ${detail.slice(0, 160)}`);
  }), [bpm, duration, style]);

  /** Liedtext vorab schreiben lassen: ersetzt das zweite Feld, damit man ihn lesen und ändern kann. */
  const writeText = async () => {
    if (generationPending.current || !prompt.trim()) return;
    generationPending.current = true;
    setBusy('text');
    try {
      const { lyrics } = (await (await request('/api/song/lyrics', prompt, isSongLyrics(text) ? '' : text)).json()) as { lyrics?: string };
      if (lyrics) setText(lyrics);
    } catch (err) {
      pushLog(`✗ ${friendlyAiError(err instanceof Error ? err.message : String(err))}`);
    } finally {
      generationPending.current = false;
      setBusy('');
    }
  };

  // Ein Auftrag per Befehl bringt nur eine Beschreibung mit; ein alter Text im Feld gehört nicht dazu.
  const generate = useCallback(async (requestedPrompt = prompt, requestedText = text) => {
    if (generationPending.current) return;
    if (!requestedPrompt.trim()) {
      pushLog('✗ Bitte zuerst den Song beschreiben.');
      return;
    }
    generationPending.current=true;
    setBusy('song');
    try {
      const resp = await request('/api/song/generate', requestedPrompt, requestedText);
      setSung(decodeURIComponent(resp.headers?.get('X-Song-Lyrics') ?? ''));
      saveGeneratedSong(await resp.blob(), requestedPrompt);
    } catch (err) {
      pushLog(`✗ ${friendlyAiError(err instanceof Error ? err.message : String(err))}`);
    } finally {
      generationPending.current=false;
      setBusy('');
    }
  }, [prompt, pushLog, request, saveGeneratedSong, text]);

  useEffect(()=>{
    const onRequest=(event:Event)=>{
      if (!isPluginSettingsHolder('song')) return;
      const wanted=(event as CustomEvent).detail?.prompt;
      if (typeof wanted!=='string' || !wanted.trim()) return;
      setPrompt(wanted);
      void generate(wanted, '');
    };
    window.addEventListener('monk:song-generate',onRequest);
    return ()=>window.removeEventListener('monk:song-generate',onRequest);
  },[generate]);

  const playlist = useMemo(
    () => samples.filter((s) => s.tags?.includes('songmonk') && s.url).slice(-8).reverse(),
    [samples],
  );
  const playing = playlist.find((s) => s.id === playingId);
  // Spur: Takte der eingestellten Länge (4/4), in 4-Takt-Phrasen gefärbt.
  const bars = Math.max(1, Math.round((Number(duration) * Number(bpm)) / 240));
  const locked = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const lastLog = log.slice(-2);

  return (
    <div className="am-rackrow am-a-song" style={locked ? { opacity: 0.5, filter: 'grayscale(1)' } : undefined}>
      <AmCard title="Stil" style={{ width: 190 }}>
        <input className="am-libq" aria-label="Style" value={style} onChange={(e) => setStyle(e.target.value)} />
        <div className="am-list am-a-scroll" role="listbox" aria-label="Stil-Vorlagen">
          {STYLE_PRESETS.map((s) => (
            <button key={s} type="button" role="option" aria-selected={style === s} className={style === s ? 'am-on' : ''} onClick={() => setStyle(s)}>{s}</button>
          ))}
        </div>
      </AmCard>

      <AmCard title="Song" style={{ flex: 1, minWidth: 480 }} right={<span className="am-vb">{bars} Takte · {bpm} BPM</span>}>
        <div className="am-a-inline am-a-top">
          <textarea
            className="am-libq am-a-ta"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={2}
            aria-label="Song-Prompt"
            maxLength={500}
            placeholder="1. Beschreibung: Stil, Stimmung, Instrumente, Gesang …"
          />
          <AmKnob size="s" value={bpm} min={40} max={220} def={128} unit="int" label="BPM" title="Tempo" onChange={(v) => setBpm(Math.round(v))} />
          <label className="am-a-field">
            <span className="am-lbl">Dauer</span>
            <select className="am-sel" aria-label="Dauer (s)" value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
              {DURATIONS.map(sec => <option key={sec} value={sec}>{clock(sec)}</option>)}
            </select>
          </label>
          <button type="button" className="am-btn am-pri" onClick={()=>void generate()} disabled={busy !== '' || aiAvail.disabled}
            title={aiAvail.reason ?? undefined}>
            {busy === 'song' ? 'Generiere Song …' : 'Song generieren'}
          </button>
          <AiRoleBadge availability={aiAvail} />
        </div>
        <div className="am-a-inline am-a-top">
          <textarea className="am-libq am-a-ta" value={text} onChange={(e) => setText(e.target.value)} rows={4} maxLength={MAX_SONG_TEXT_CHARS}
            aria-label="Text oder Anweisungen"
            placeholder="2. Text oder Anweisungen: fertiger Liedtext mit [Verse] und [Chorus], oder ein Wunsch wie „deutscher Text über eine Zugfahrt“. Leer: die KI schreibt frei." />
          <div className="am-a-field">
            <button type="button" className="am-btn" onClick={() => { void writeText(); }} disabled={busy !== '' || !prompt.trim()}
              title="Schreibt den Liedtext in das Feld, bevor der Song entsteht">{busy === 'text' ? 'Schreibe …' : 'Text schreiben'}</button>
            <span className="am-hint" aria-live="polite">{!text.trim() ? 'KI schreibt den Text' : isSongLyrics(text) ? 'Wird so gesungen' : 'Anweisung für die KI'}</span>
          </div>
        </div>
        {sung && (
          <details className="am-hint">
            <summary>Text des letzten Songs</summary>
            <p style={{ whiteSpace: 'pre-line' }}>{sung}</p>
            <button type="button" className="am-btn" onClick={() => { setText(sung); setSung(''); }}>In das Feld übernehmen</button>
          </details>
        )}
        <div className="am-a-lane" aria-label={playing ? `Vorschau ${playing.name}` : `Struktur ${bars} Takte`}>
          {Array.from({ length: Math.min(bars, 64) }, (_, i) => (
            <i key={i} style={{ ['--pc' as string]: `hsl(${(Math.floor(i / 4) * 52 + 30) % 360} 70% 58%)` }} />
          ))}
          {playing ? <b className="am-a-ph" style={{ left: `${progress * 100}%` }} /> : null}
          <span className="am-a-lanelbl am-mono">{playing ? playing.name : `${clock(duration)} min · ${bars} Takte`}</span>
        </div>
      </AmCard>

      <AmCard title="Playlist" style={{ width: 280 }} right={playingId ? <button type="button" className="am-tg am-on" onClick={stopPreview}>■</button> : null}>
        <div className="am-list am-a-scroll" role="listbox" aria-label="Erzeugte Songs">
          {playlist.length === 0 ? <span className="am-hint">Noch keine Songs – erzeugte Songs erscheinen hier.</span> : null}
          {playlist.map((s) => (
            <button
              key={s.id}
              type="button"
              role="option"
              aria-selected={playingId === s.id}
              className={playingId === s.id ? 'am-on' : ''}
              title={s.description}
              onClick={() => (playingId === s.id ? stopPreview() : s.url && playUrl(s.id, s.url))}
            >
              <span className="am-a-ell">{s.name}</span><i>{playingId === s.id ? '■' : '▶'}</i>
            </button>
          ))}
        </div>
        <div className="am-a-log am-mono" aria-live="polite">
          {lastLog.length === 0 && <div className="am-hint">Noch keine Generierung.</div>}
          {lastLog.map((line, i) => <div key={i} className={line.startsWith('✓') ? 'am-a-ok' : 'am-a-err'}>{line}</div>)}
        </div>
      </AmCard>
    </div>
  );
});
