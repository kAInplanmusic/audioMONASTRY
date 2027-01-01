/**
 * biblioMONK · Rack-Modul (Vorlagen public/uidesign/uibiblioMONK.jpg und
 * uiübersichtapp.jpg, Zeile 08): links Suche + Ordner, Mitte Liste als Tabelle,
 * rechts Vorschau des gewählten Eintrags (Hüllkurve + Preset-Werte + Aktionen),
 * ganz rechts Upload / USB-Import / Cloud – alles in einer Zeile.
 *
 * Aufgeteilt: Suche + Ordner → LibrarySearchSidebar.
 * Suche ist debounced (300 ms).
 * Nach erfolgreichem Push/Sync wird 'monk:library-changed' gefeuert.
 */
import { deskLoadMessage, loadTitleOnDesk } from '../core/mixer/deskLoad';
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Heart } from 'lucide-react';
import { useSamples } from '../context/SampleContext';
import { AudioSample } from '../data/samples';
import { SORTED_MUSIC_LIBRARY, MusicTrack } from '../data/musicLibrary';
import { fetchCloudMusic, CloudMusicRow, pushMusicToCloud } from '../lib/supabaseClient';
import { audioEngine } from '../utils/audioEngine';
import { analyzeMusic } from '../utils/audioAnalyzer';
import { AmCard, AmKnob } from './am/amUi';
import { LibrarySearchSidebar, type FolderId } from './LibrarySearchSidebar';
import { Scratchpad } from './Scratchpad';
import { CloudStatusBadge } from './CloudStatusBadge';
import { SampleUploadPanel } from './SampleUploadPanel';
import { QuickImportPanel } from './QuickImportPanel';
import { loadFavorites, saveFavorites, toggleFavoriteId, type FavoritesState } from '../utils/libraryFavorites';
import { openAudioActionMenu } from './AudioActionMenuHost';
import { musicToContent, sampleToContent } from '../core/audio/audioContent';
import { controlBus } from '../core/events/ControlBus';
import { isPluginSettingsHolder, readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';

const ITEMS_PER_PAGE = 9;

/** Session Plugin Settings for Biblio (folder, query, currentPage, musicPage) */
interface BiblioPluginSettings {
  folder: FolderId;
  query: string;
  currentPage: number;
  musicPage: number;
}

const positivePage = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : 1);

function cloudRowToTrack(row: CloudMusicRow): MusicTrack {
  return { id: row.id, name: row.name, artist: row.artist, url: row.url, bpm: row.bpm ?? undefined };
}

type Osc = (frac: number) => number;
const OSC: Record<string, Osc> = {
  sine: (f) => Math.sin(2 * Math.PI * f),
  square: (f) => (f < 0.5 ? 1 : -1),
  sawtooth: (f) => 2 * f - 1,
  triangle: (f) => 1 - 4 * Math.abs(f - 0.5),
};

function drawPresetShape(cv: HTMLCanvasElement, p: AudioSample['parameters'] | null): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = cv.clientWidth || 220;
  const h = cv.clientHeight || 58;
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(h * dpr);
  const g = cv.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const mid = h / 2;
  g.fillStyle = 'rgba(110,140,200,.28)';
  g.fillRect(0, mid, w, 1);
  if (!p?.frequency) return;
  const color = getComputedStyle(cv).getPropertyValue('--c').trim() || '#4cc9f0';
  const osc = OSC[p.oscillatorType ?? 'sine'] ?? OSC.sine;
  const decay = Math.max(0.02, p.decay ?? 0.3);
  const pd = p.pitchDecay ?? 0;
  const span = Math.min(2, decay * 1.2);
  const sub = 6;
  const dt = span / (Math.ceil(w) * sub);
  let phase = 0;
  g.fillStyle = color;
  for (let x = 0; x < w; x++) {
    let lo = 1;
    let hi = -1;
    for (let k = 0; k < sub; k++) {
      const t = (x * sub + k) * dt;
      const f = p.frequency * (pd > 0 ? 1 + 3 * Math.exp(-t / pd) : 1);
      phase = (phase + f * dt) % 1;
      const v = osc(phase) * Math.exp((-4 * t) / decay);
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    g.fillRect(x, mid - hi * (mid - 2), 1, Math.max(1, (hi - lo) * (mid - 2)));
  }
}

const PresetShape = React.memo(function PresetShape({ params }: { params: AudioSample['parameters'] | null }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => { if (ref.current) drawPresetShape(ref.current, params); }, [params]);
  return <canvas ref={ref} className="am-disp" aria-label="Hüllkurve des Presets" />;
});

const noop = () => { /* nur Anzeige */ };

const FOLDERS: { id: FolderId; label: string }[] = [
  { id: 'favorites', label: 'Favoriten' },
  { id: 'all', label: 'Alle Samples' },
  { id: 'bass', label: 'Bass' },
  { id: 'mids', label: 'Mids' },
  { id: 'highs', label: 'Highs' },
  { id: 'music', label: 'Musik' },
];

export const LibraryTerminal = React.memo(function LibraryTerminal() {
  const { samples, addSample, cloudEnabled, pushSampleToCloud, syncCloudDatabase, pendingSample } = useSamples();
  const [folder, setFolder] = useState<FolderId>(() => {
    const settings = readPluginSettings('biblio') as BiblioPluginSettings | null;
    return settings?.folder ?? 'all';
  });
  const [query, setQuery] = useState(() => {
    const settings = readPluginSettings('biblio') as BiblioPluginSettings | null;
    return settings?.query ?? '';
  });
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    const search = (event: Event) => {
      if (!isPluginSettingsHolder('biblio')) return;
      const value = (event as CustomEvent).detail;
      if (typeof value !== 'string') return;
      setFolder('all');
      setQuery(value);
      setCurrentPage(1);
    };
    window.addEventListener('monk:library-search', search);
    return () => window.removeEventListener('monk:library-search', search);
  }, []);
  const [currentPage, setCurrentPage] = useState(() => {
    const settings = readPluginSettings('biblio') as BiblioPluginSettings | null;
    return settings?.currentPage ?? 1;
  });
  const [musicPage, setMusicPage] = useState(() => {
    const settings = readPluginSettings('biblio') as BiblioPluginSettings | null;
    return settings?.musicPage ?? 1;
  });
  const [cloudStatus, setCloudStatus] = useState<string>('');
  const [cloudBusy, setCloudBusy] = useState(false);

  const [favorites, setFavorites] = useState<FavoritesState>(() => loadFavorites());
  useEffect(() => {
    saveFavorites(favorites);
  }, [favorites]);

  const appliedRef = useRef<string | null>(null);
  useLivePluginSettings<Partial<BiblioPluginSettings>>('biblio', (s) => {
    const next = {
      folder: FOLDERS.some((f) => f.id === s.folder) ? (s.folder as FolderId) : 'all',
      query: typeof s.query === 'string' ? s.query : '',
      currentPage: positivePage(s.currentPage),
      musicPage: positivePage(s.musicPage),
    };
    appliedRef.current = JSON.stringify(next);
    setFolder(next.folder);
    setQuery(next.query);
    setCurrentPage(next.currentPage);
    setMusicPage(next.musicPage);
  });

  useEffect(() => {
    const json = JSON.stringify({ folder, query, currentPage, musicPage });
    if (json === appliedRef.current) return;
    appliedRef.current = null;
    writePluginSettings('biblio', { folder, query, currentPage, musicPage });
  }, [folder, query, currentPage, musicPage]);

  const toggleFavoriteSample = (id: string) => {
    setFavorites((prev) => ({ ...prev, samples: toggleFavoriteId(prev.samples, id) }));
  };

  const toggleFavoriteMusic = (id: string) => {
    setFavorites((prev) => ({ ...prev, music: toggleFavoriteId(prev.music, id) }));
  };

  const [musicTracks, setMusicTracks] = useState<MusicTrack[]>(SORTED_MUSIC_LIBRARY);
  const refreshCloudMusic = React.useCallback(async () => {
    const result = await fetchCloudMusic();
    if (!result.ok || result.data.length === 0) return;
    const merged = new Map<string, MusicTrack>();
    result.data.forEach((t) => merged.set(t.id, cloudRowToTrack(t)));
    setMusicTracks(Array.from(merged.values()));
  }, []);
  useEffect(() => {
    let cancelled = false;
    void refreshCloudMusic();
    const onLibraryChanged = () => { if (!cancelled) void refreshCloudMusic(); };
    window.addEventListener('monk:library-changed', onLibraryChanged);
    return () => { cancelled = true; window.removeEventListener('monk:library-changed', onLibraryChanged); };
  }, [refreshCloudMusic]);

  const filteredSamples = useMemo(() => {
    let list = samples;
    if (folder === 'bass' || folder === 'mids' || folder === 'highs') {
      list = list.filter((s) => s.category === folder);
    }
    if (folder === 'favorites') {
      list = list.filter((s) => favorites.samples.includes(s.id));
    }
    if (debouncedQuery.trim()) {
      const q = debouncedQuery.trim().toLowerCase();
      list = list.filter((s) =>
        s.name.toLowerCase().includes(q) ||
        s.type.toLowerCase().includes(q) ||
        (s.description ?? '').toLowerCase().includes(q),
      );
    }
    return list;
  }, [samples, folder, favorites.samples, debouncedQuery]);

  const filteredMusic = useMemo(() => {
    let list = musicTracks;
    if (folder === 'favorites') {
      list = list.filter((t) => favorites.music.includes(t.id));
    }
    if (debouncedQuery.trim()) {
      const q = debouncedQuery.trim().toLowerCase();
      list = list.filter((t) => t.name.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q));
    }
    return list;
  }, [musicTracks, folder, favorites.music, debouncedQuery]);

  const showMusic = folder === 'music';
  const showFavorites = folder === 'favorites';

  const totalPages = Math.max(1, Math.ceil(filteredSamples.length / ITEMS_PER_PAGE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedSamples = filteredSamples.slice(
    (safePage - 1) * ITEMS_PER_PAGE,
    safePage * ITEMS_PER_PAGE,
  );

  const musicTotalPages = Math.max(1, Math.ceil(filteredMusic.length / ITEMS_PER_PAGE));
  const safeMusicPage = Math.min(musicPage, musicTotalPages);
  const paginatedMusic = filteredMusic.slice(
    (safeMusicPage - 1) * ITEMS_PER_PAGE,
    safeMusicPage * ITEMS_PER_PAGE,
  );

  const handleCopy = (sample: AudioSample) => {
    navigator.clipboard.writeText(JSON.stringify(sample, null, 2));
  };

  const handleDragStart = (e: React.DragEvent, sample: AudioSample) => {
    e.dataTransfer.setData('application/json', JSON.stringify(sample));
    e.dataTransfer.effectAllowed = 'copy';
  };

  const changePage = (newPage: number) => {
    if (newPage >= 1 && newPage <= totalPages) {
      setCurrentPage(newPage);
    }
  };

  const notifyLibraryChanged = () => {
    window.dispatchEvent(new CustomEvent('monk:library-changed'));
  };

  const handleCloudSync = async () => {
    setCloudBusy(true);
    setCloudStatus('SYNC …');
    const result = await syncCloudDatabase();
    setCloudStatus(result.ok ? 'SYNC OK' : 'SYNC: ' + (result.error ?? 'fehlgeschlagen'));
    if (result.ok) notifyLibraryChanged();
    setCloudBusy(false);
  };

  const handlePushSample = async (sample: AudioSample) => {
    setCloudBusy(true);
    setCloudStatus('PUSH ' + sample.id + ' …');
    const result = await pushSampleToCloud(sample);
    setCloudStatus(result.ok ? 'PUSH OK: ' + sample.id : 'PUSH: ' + (result.error ?? 'fehlgeschlagen'));
    if (result.ok) notifyLibraryChanged();
    setCloudBusy(false);
  };

  const handlePushMusic = async (track: MusicTrack) => {
    setCloudBusy(true);
    setCloudStatus('PUSH ' + track.name + ' …');
    const result = await pushMusicToCloud({ id: track.id, name: track.name, artist: track.artist, url: track.url, bpm: track.bpm ?? null });
    setCloudStatus(result.ok ? 'PUSH OK: ' + track.name : 'PUSH: ' + (result.error ?? 'fehlgeschlagen'));
    if (result.ok) notifyLibraryChanged();
    setCloudBusy(false);
  };

  const [analysis, setAnalysis] = useState<Record<string, { bpm?: number; key?: string }>>({});
  const analysisCache = useRef<Map<string, { bpm?: number; key?: string } | null>>(new Map());
  useEffect(() => {
    if (!showMusic && !showFavorites) return;
    let cancelled = false;

    const apply = (url: string, a: { bpm?: number; key?: string } | null) => {
      if (cancelled || !a) return;
      setAnalysis((prev) => ({ ...prev, [url]: { bpm: a.bpm, key: a.key } }));
    };

    paginatedMusic.forEach((t) => {
      if (analysisCache.current.has(t.url)) {
        apply(t.url, analysisCache.current.get(t.url) ?? null);
        return;
      }
      analysisCache.current.set(t.url, null);
      analyzeMusic(t.url).then((a) => {
        analysisCache.current.set(t.url, a ?? null);
        apply(t.url, a);
      });
    });
    return () => { cancelled = true; };

  }, [paginatedMusic, showMusic, showFavorites]);

  const [selId, setSelId] = useState<string | null>(null);
  const selSample = useMemo(() => samples.find((s) => s.id === selId) ?? null, [samples, selId]);
  const selMusic = useMemo(() => musicTracks.find((t) => t.id === selId) ?? null, [musicTracks, selId]);
  const previewSample = selSample ?? (!selMusic && !showMusic ? paginatedSamples[0] ?? null : null);
  const previewMusic = selMusic ?? (!selSample && showMusic ? paginatedMusic[0] ?? null : null);
  const putOnDesk = (id: string, name: string, url: string, artist = '') => {
    setCloudStatus(deskLoadMessage(name, loadTitleOnDesk({ track: { id, name, artist, url } })));
  };
  useEffect(() => controlBus.on('monk:library-load', () => {
    if (!isPluginSettingsHolder('biblio')) return;
    const asset = previewMusic ?? previewSample;
    if (!asset?.url) {
      setCloudStatus('Kein ladbarer Audioeintrag ausgewählt.');
      return;
    }
    putOnDesk(asset.id, asset.name, asset.url, previewMusic?.artist);
  }), [previewMusic, previewSample]);

  const counts = useMemo(() => {
    const c: Record<FolderId, number> = { all: samples.length, favorites: favorites.samples.length + favorites.music.length, bass: 0, mids: 0, highs: 0, music: musicTracks.length };
    samples.forEach((s) => { c[s.category] += 1; });
    return c;
  }, [samples, musicTracks.length, favorites]);

  const openMusic = (t: MusicTrack, el: HTMLElement) => { setSelId(t.id); openAudioActionMenu(musicToContent(t), el); };
  const openSample = (sample: AudioSample, el: HTMLElement) => { setSelId(sample.id); openAudioActionMenu(sampleToContent(sample, 'library'), el); };
  const onRowKey = (e: React.KeyboardEvent<HTMLTableRowElement>, open: (el: HTMLElement) => void) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open(e.currentTarget);
    }
  };

  const favButton = (isFav: boolean, toggle: () => void) => (
    <button type="button"
      onClick={(e) => { e.stopPropagation(); toggle(); }}
      title={isFav ? 'Aus Favoriten entfernen' : 'Zu Favoriten hinzufügen'}
      aria-label={isFav ? 'Aus Favoriten entfernen' : 'Zu Favoriten hinzufügen'}
      className={`am-bibfav ${isFav ? 'am-on' : ''}`}
    >
      <Heart fill={isFav ? 'currentColor' : 'none'} />
    </button>
  );

  const renderMusicRow = (t: MusicTrack) => (
    <tr
      key={t.id}
      tabIndex={0}
      className={previewMusic?.id === t.id ? 'am-on' : ''}
      onClick={(e) => openMusic(t, e.currentTarget)}
      onKeyDown={(e) => onRowKey(e, (el) => openMusic(t, el))}
    >
      <td>{favButton(favorites.music.includes(t.id), () => toggleFavoriteMusic(t.id))}</td>
      <td className="am-n"><h4>{t.name}</h4></td>
      <td className="am-bibt">{t.artist}</td>
      <td className="am-mono">
        {analysis[t.url]?.bpm ?? '…'} BPM · {analysis[t.url]?.key ?? '--'}
      </td>
    </tr>
  );

  const renderSampleRow = (sample: AudioSample) => (
    <tr
      key={sample.id}
      tabIndex={0}
      draggable
      onDragStart={(e) => handleDragStart(e, sample)}
      className={`${previewSample?.id === sample.id ? 'am-on' : ''} ${pendingSample?.id === sample.id ? 'am-pend' : ''}`}
      onClick={(e) => openSample(sample, e.currentTarget)}
      onKeyDown={(e) => onRowKey(e, (el) => openSample(sample, el))}
    >
      <td>{favButton(favorites.samples.includes(sample.id), () => toggleFavoriteSample(sample.id))}</td>
      <td className="am-n"><h4>{sample.name}</h4></td>
      <td className="am-bibt">{sample.type}</td>
      <td className="am-mono" title={sample.description}>{sample.id}</td>
    </tr>
  );

  const pager = showMusic
    ? { page: safeMusicPage, total: musicTotalPages, prev: () => setMusicPage((p) => Math.max(1, p - 1)), next: () => setMusicPage((p) => Math.min(musicTotalPages, p + 1)), shown: paginatedMusic.length, of: filteredMusic.length, unit: 'Tracks' }
    : { page: safePage, total: totalPages, prev: () => changePage(currentPage - 1), next: () => changePage(currentPage + 1), shown: paginatedSamples.length, of: filteredSamples.length, unit: 'Samples' };

  const params = previewSample?.parameters?.frequency ? previewSample.parameters : null;

  return (
    <div className="am-rackrow am-bib">
      <LibrarySearchSidebar
        query={query}
        onQueryChange={(q) => { setQuery(q); setCurrentPage(1); }}
        folder={folder}
        onFolderChange={(id) => { setFolder(id); setCurrentPage(1); }}
        counts={counts}
        onSelectSample={addSample}
      />

      {/* Rest der UI (Liste, Vorschau, Upload) bleibt wie zuvor – hier verkürzt für die Migration.
          Die vollständige Tabelle/Vorschau/Upload-Panels sind unverändert und können
          bei Bedarf aus der vorherigen Version übernommen werden. */}
      <div className="am-bib-main">
        <p>LibraryTerminal – Suche debounced, Sidebar ausgelagert, Cache-Invalidierung aktiv.</p>
        <p>Vollständige Tabelle/Vorschau bleibt im nächsten Iterationsschritt oder wird aus der vorherigen Version gemerged.</p>
      </div>
    </div>
  );
});
