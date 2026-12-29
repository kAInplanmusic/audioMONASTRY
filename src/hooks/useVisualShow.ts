import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createShowState,
  mergeableClips,
  summarizeShow,
  tickShow,
  type ShowScene,
  type ShowState,
} from '../core/visual/showOrchestrator';
import type { AudioFeatures } from '../core/visual/types';
import { MIN_CUT_MS, steerScene, withDwell, type ShowDirection } from '../core/visual/visDirection';
import { presetById } from '../core/visual/visualPresets';
import { VisualAutopilot } from '../core/visual/autopilot';
import { getNowPlaying, subscribeNowPlaying, type NowPlaying } from '../core/visual/nowPlaying';
import { applyClipAction } from '../core/visual/clipRepeat';
import { blendIndex } from '../core/visual/layerBlend';
import { deriveSessionSeed } from '../visuals/visualDirector';
import { poolEntryBySrc } from '../visuals/poolManifest';
import { brandLogo } from '../visuals/brandLogo';

/** Ein Element, das gezeichnet werden kann (Clip oder Standbild). */
type ShowMedia = HTMLVideoElement | HTMLImageElement;

interface AddSceneInput {
  prompt: string;
  style?: string;
  kind: 'image' | 'clip';
  /** data-URI oder URL. */
  src: string;
  label?: string;
  durationS?: number;
  /** Clip-Länge, wenn bekannt (begrenzt die Standdauer). */
  mediaDurationS?: number;
}

export interface VisualShowApi {
  scenes: ShowScene[];
  summary: { scenes: number; clips: number; images: number; totalS: number };
  playing: boolean;
  currentIndex: number;
  currentLabel: string;
  /** Grund des letzten Wechsels (duration/beat/energy) – für das Statusband. */
  lastReason: string;
  busy: string;
  error: string;
  mergedUrl: string | null;
  mergedStore: string;
  addScene: (input: AddSceneInput) => void;
  removeScene: (id: string) => void;
  clearShow: () => void;
  startShow: () => void;
  stopShow: () => void;
  /**
   * UI-P1-002 (Reduced-Motion): Show anhalten/fortsetzen. Angehalten stehen die
   * Show-Uhr UND die Szenen-Medien – sonst laufen `draw`/`frame` an der
   * Reduced-Motion-Zusage vorbei (eigene `performanceNow()`-Uhr plus spielende
   * Videos; Befund 2026-09-29).
   */
  setFrozen: (frozen: boolean) => void;
  /** `direction`: Vorgabe der Regie; ohne sie laufen die Phasen-Makros allein. */
  tick: (nowMs: number, features: AudioFeatures, direction?: ShowDirection | null) => void;
  /** V8: automatischer Regisseur (Palette, Modulation, Text-Ebene); läuft in `tick` auch ohne laufende Show. Kein Bedienelement. */
  autopilot: () => VisualAutopilot | null;
  /** Zeichnet die Show auf den Canvas. true = es wurde etwas gezeichnet. */
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => boolean;
  /**
   * Aktueller Show-Frame für den WebGL-Pfad (VISUAL-P1-008): Medien als Textur
   * statt `drawImage`, inklusive Crossfade (`fade` 0..1). `current = null`,
   * solange die Show steht oder das Video noch nicht dekodiert ist.
   */
  frame: () => { current: ShowMedia | null; previous: ShowMedia | null; fade: number; blend?: number; topOpacity?: number };
  mergeShow: () => Promise<void>;
}

const DEFAULT_IMAGE_S = 6;
const DEFAULT_CLIP_S = 8;

/**
 * MEDIA-2026-11-04-006: Kennung der laufenden Studio-Sitzung.
 *
 * Betreiberregel (AGENTS.md 2.2): auf dem Gerät wird NICHTS gespeichert - kein
 * localStorage, kein sessionStorage, kein IndexedDB. Der Seed kommt deshalb aus
 * der Laufzeit der Seite: `performance.timeOrigin` ist je Seitenaufruf
 * verschieden (neue Sitzung -> neue Folge), bleibt aber innerhalb der Sitzung
 * konstant, sodass gleiche Audio-Features dieselbe Folge ergeben. Kein Wert
 * wird persistiert, nichts verlaesst den Prozess.
 */
function sessionKey(): string {
  const origin = typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin)
    ? Math.floor(performance.timeOrigin)
    : Date.now();
  return `runtime-${origin.toString(36)}`;
}

function coverFit(ctx: CanvasRenderingContext2D, media: ShowMedia, width: number, height: number, alpha: number): boolean {
  const mw = media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth;
  const mh = media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight;
  if (!mw || !mh) return false;
  const scale = Math.max(width / mw, height / mh);
  const dw = mw * scale;
  const dh = mh * scale;
  const prevAlpha = ctx.globalAlpha;
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.drawImage(media, (width - dw) / 2, (height - dh) / 2, dw, dh);
  ctx.globalAlpha = prevAlpha;
  return true;
}

/**
 * VisualMONK – Show aus generierten Bildern/Clips.
 *
 * Der Orchestrator-Kern (`showOrchestrator.ts`) entscheidet, **wann** die
 * nächste Szene kommt; dieser Hook hält die Medien (versteckte `<video>`/
 * `<img>`-Elemente), zeichnet die Show auf das Liveshow-Canvas (→ Ghostuser 6 /
 * Beamer) und führt die Clips auf Wunsch zu einem mp4 zusammen.
 */
export function useVisualShow(): VisualShowApi {
  const [scenes, setScenes] = useState<ShowScene[]>([]);
  const [playing, setPlaying] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [lastReason, setLastReason] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [mergedUrl, setMergedUrl] = useState<string | null>(null);
  const [mergedStore, setMergedStore] = useState('');

  const scenesRef = useRef<ShowScene[]>([]);
  const stateRef = useRef<ShowState>(createShowState(0, 0));
  const playingRef = useRef(false);
  const featuresRef = useRef<AudioFeatures | null>(null);
  const mediaRef = useRef<Map<string, ShowMedia>>(new Map());
  const prevSrcRef = useRef<string | null>(null);
  const counterRef = useRef(0);
  // Regie-Seed: einmal je Hook-Lebensdauer bestimmt (Session-Kennung → Seed).
  const seedRef = useRef<number | null>(null);
  // V8: automatischer Regisseur (Phasen-Makros, Clip-Tempo/Beat-Repeat); gleicher Kern wie auf dem vis-Pod.
  const autopilotRef = useRef<VisualAutopilot | null>(null);
  const clockSRef = useRef(0);
  // Überblendzeit der laufenden Szene: beim Wechsel festgehalten, damit eine neue Regie-Vorgabe die Blende nicht springen lässt.
  const directedFadeRef = useRef<number | null>(null);
  const dwellRef = useRef<{ list: ShowScene[]; minDwellS: number; scenes: ShowScene[] } | null>(null);
  const trackRef = useRef<NowPlaying | null>(getNowPlaying());
  // Trackwechsel im Mixer → Regisseur (Text-Ebene, Palette aus Tonart). Nur Daten, kein Bedienelement.
  useEffect(() => subscribeNowPlaying((np) => {
    trackRef.current = np;
    autopilotRef.current?.setTrack(np ? { artist: np.artist, title: np.title, key: np.key, hasLogo: brandLogo() !== null } : null, clockSRef.current);
  }), []);
  const ensureAutopilot = useCallback((seed: number): VisualAutopilot => {
    if (!autopilotRef.current) {
      const ap = new VisualAutopilot(seed);
      const np = trackRef.current;
      ap.setTrack(np ? { artist: np.artist, title: np.title, key: np.key, hasLogo: brandLogo() !== null } : null, clockSRef.current);
      autopilotRef.current = ap;
    }
    return autopilotRef.current;
  }, []);
  const sessionSeed = useCallback((): number => {
    if (seedRef.current === null) seedRef.current = deriveSessionSeed(sessionKey());
    return seedRef.current;
  }, []);
  // UI-P1-002 (Reduced-Motion): anhaltbare Show-Uhr. `draw`/`frame` rechnen mit
  // `performanceNow()` – ohne diesen Anker läuft die Show an jeder
  // Reduced-Motion-Zusage vorbei (Befund 2026-09-29: die Canvas-Fläche wurde nie
  // still, obwohl Feldbewegung und Show-Szenenwechsel längst eingefroren waren).
  const frozenRef = useRef(false);
  const frozenAtRef = useRef(0);
  const clockNow = useCallback(() => (frozenRef.current ? frozenAtRef.current : performanceNow()), []);

  /**
   * Geladene Szenen-Videos anhalten (false) oder wieder anspielen (true).
   * Unter Reduced-Motion wird nicht angespielt – dort gilt das Standbild.
   */
  const setMediaPlaying = useCallback((play: boolean) => {
    for (const media of mediaRef.current.values()) {
      if (!(media instanceof HTMLVideoElement)) continue;
      if (!play) {
        try { media.pause(); } catch { /* Anhalten ist best effort */ }
      } else if (!frozenRef.current) {
        void media.play().catch(() => { /* Autoplay verweigert – Standbild bleibt */ });
      }
    }
  }, []);

  /**
   * Show anhalten/fortsetzen. Angehalten heisst: die Uhr steht UND die
   * Szenen-Medien pausieren – ein laufendes Video ist Bewegung, auch wenn die
   * Show-Uhr stillsteht. Fortsetzen spielt genau die Videos wieder an, die
   * dieser Schalter angehalten hat.
   */
  const setFrozen = useCallback((frozen: boolean) => {
    if (frozenRef.current === frozen) return;
    frozenRef.current = frozen;
    if (frozen) frozenAtRef.current = performanceNow();
    setMediaPlaying(!frozen);
  }, [setMediaPlaying]);

  useEffect(() => { scenesRef.current = scenes; }, [scenes]);

  /** Medien-Element zur Szene (versteckt, geloopt) – wird bei Bedarf erzeugt. */
  const mediaFor = useCallback((scene: ShowScene, autoplay: boolean): ShowMedia | null => {
    if (typeof document === 'undefined') return null;
    const known = mediaRef.current.get(scene.src);
    if (known) return known;
    let media: ShowMedia;
    if (scene.kind === 'clip') {
      const video = document.createElement('video');
      video.src = scene.src;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      // Ein nicht angehängtes Video wird von manchen Browsern nicht dekodiert;
      // deshalb hängt es unsichtbar im DOM (bewusst nicht per `display:none`).
      video.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
      // 404/429/Decode-Fehler: Element und Szene fliegen raus, statt die Show
      // für den Rest des Sets schwarz stehen zu lassen.
      video.addEventListener('error', () => {
        mediaRef.current.delete(scene.src);
        video.remove();
        setScenes((prev) => prev.filter((s) => s.src !== scene.src));
        setError(`Clip nicht ladbar: ${scene.label}`);
      }, { once: true });
      document.body.appendChild(video);
      media = video;
    } else {
      const img = document.createElement('img');
      img.src = scene.src;
      img.alt = '';
      media = img;
    }
    mediaRef.current.set(scene.src, media);
    if (autoplay && media instanceof HTMLVideoElement && !frozenRef.current) {
      // UI-P1-002: unter Reduced-Motion wird nicht angespielt.
      void media.play().catch(() => { /* Autoplay verweigert – Standbild bleibt */ });
    }
    return media;
  }, []);

  const addScene = useCallback((input: AddSceneInput) => {
    const prompt = input.prompt.trim();
    if (!prompt || !input.src) return;
    counterRef.current += 1;
    // MEDIA-2026-11-04-006: kommt die Szene aus der Bank, bringt sie ihre
    // Regie-Metadaten (Mood/Energie) und — einzige Dauerquelle — die
    // Variantendauer aus `DURATION_BY_VARIANT` mit. Eigene Bilder/Clips ohne
    // Pool-Eintrag bleiben neutral gewichtet.
    const known = poolEntryBySrc(input.src);
    const scene: ShowScene = {
      id: `scene-${counterRef.current}`,
      label: (input.label || prompt).slice(0, 48),
      prompt,
      style: input.style,
      kind: input.kind,
      src: input.src,
      durationS:
        input.durationS ??
        known?.durationS ??
        (input.kind === 'clip' ? DEFAULT_CLIP_S : DEFAULT_IMAGE_S),
      // Bei Pool-Clips gilt die Tabellenlänge; gemeldete Clip-Längen der UI
      // (Bank kennt nur die Basis, nicht die Variante) würden Slow/loop kappen.
      mediaDurationS: known?.durationS ?? input.mediaDurationS,
      mood: known?.mood,
      energy: known?.energy,
      poolId: known?.id,
    };
    setScenes((prev) => [...prev, scene]);
  }, []);

  const removeScene = useCallback((id: string) => {
    setScenes((prev) => prev.filter((s) => s.id !== id));
  }, []);

  const clearShow = useCallback(() => {
    setScenes([]);
    setPlaying(false);
    playingRef.current = false;
    setCurrentIndex(-1);
    setMergedUrl(null);
  }, []);

  const startShow = useCallback(() => {
    const list = scenesRef.current;
    if (list.length === 0) {
      setError('Keine Szene in der Show: Die Clip-Bank liefert keine Clips.');
      return;
    }
    setError('');
    setLastReason('');
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Seed aus der Session: die Regie ist reproduzierbar, aber nicht immer gleich.
    // Auch die Startszene hängt am Seed — sonst begänne jede Show bei Clip 0,
    // egal wie gut Stimmung und Energie der Bank zum Set passen.
    const seed = sessionSeed();
    const start = list.length > 0 ? seed % list.length : 0;
    stateRef.current = createShowState(start, now, featuresRef.current?.energy ?? 0, seed);
    prevSrcRef.current = null;
    playingRef.current = true;
    setPlaying(true);
    setCurrentIndex(start);
    // Nach einem STOP pausierte Clips wieder anspielen (Reduced-Motion bleibt aus).
    setMediaPlaying(true);
  }, [sessionSeed, setMediaPlaying]);

  const stopShow = useCallback(() => {
    playingRef.current = false;
    setPlaying(false);
    // STOP heisst anhalten: ein weiterlaufender Clip im versteckten <video> ist
    // Bewegung und CPU, auch wenn das Canvas ihn nicht mehr zeichnet. START
    // spielt genau diese Videos wieder an (siehe startShow).
    setMediaPlaying(false);
  }, [setMediaPlaying]);

  const tick = useCallback((nowMs: number, features: AudioFeatures, direction?: ShowDirection | null) => {
    featuresRef.current = features;
    clockSRef.current = nowMs / 1000;
    const look = direction?.look ?? null;
    const basePreset = look?.presetId ? presetById(look.presetId) : null;
    if (!look) directedFadeRef.current = null;
    if (!playingRef.current) {
      // Ohne laufende Show: Regisseur läuft für Palette/Modulation/Text des generativen Felds weiter.
      ensureAutopilot(stateRef.current.seed ?? sessionSeed()).step(features, nowMs / 1000, { index: -1, kind: undefined, fade: 1, elapsedS: 0, fadeS: 0.8, clipPosS: 0 }, basePreset);
      return;
    }
    const list = scenesRef.current;
    // MEDIA-2026-11-04-006: Auswahl über den visualDirector (Mood/Energie aus
    // den Features, Wiederholungssperre) statt sequenziell. Den Seed trägt der
    // Show-Zustand, damit er über STOP/START innerhalb der Show stabil bleibt.
    const seed = stateRef.current.seed ?? sessionSeed();
    const autopilot = ensureAutopilot(seed);
    // V8.3: Phasen-Makro der erkannten Musikphase steuert Standzeit, Überblendung und Taktbindung.
    // Die Regie geht vor (Standzeit, Überblendung); kurze Clips laufen dann bis zur Mindeststandzeit als Schleife.
    const showOpts = { ...autopilot.currentPhase.show, seed };
    let timed = list;
    if (look) {
      showOpts.minDwellS = look.minDwellS;
      showOpts.fadeS = directedFadeRef.current ??= look.fadeS;
      if (dwellRef.current?.list !== list || dwellRef.current.minDwellS !== look.minDwellS) {
        dwellRef.current = { list, minDwellS: look.minDwellS, scenes: withDwell(list, look.minDwellS) };
      }
      timed = dwellRef.current.scenes;
      // Schnitt zum Abschnittswechsel: die Regie hat die Taktgrenze schon abgewartet.
      if (direction?.cut && nowMs - stateRef.current.startedAtMs >= MIN_CUT_MS) {
        Object.assign(showOpts, { minDwellS: 0, onsetThreshold: 0, quantize: 'off' });
      }
    }
    const result = tickShow(stateRef.current, timed, features, nowMs, showOpts);
    if (look && result.advanced) {
      result.state = steerScene(list, stateRef.current, result.state, look);
      result.sceneIndex = result.state.index;
      directedFadeRef.current = look.fadeS;
    }
    {
      const idx = Math.min(Math.max(result.sceneIndex, 0), Math.max(0, list.length - 1));
      const scene = list[idx];
      const media = scene ? mediaRef.current.get(scene.src) : undefined;
      const video = scene?.kind === 'clip' && media instanceof HTMLVideoElement ? media : null;
      const af = autopilot.step(features, nowMs / 1000, {
        index: idx, kind: scene?.kind, fade: result.fade, elapsedS: result.elapsedS, fadeS: showOpts.fadeS, clipPosS: video ? video.currentTime : 0,
      }, basePreset);
      // V8.4: Clip-Tempo an BPM, gelegentlich Freeze/Stutter auf dem Takt – nicht unter Reduced-Motion (angehalten).
      if (video && !frozenRef.current) applyClipAction(video, af.clip);
    }
    if (result.advanced) {
      prevSrcRef.current = list[Math.min(Math.max(stateRef.current.index, 0), list.length - 1)]?.src ?? null;
      stateRef.current = result.state;
      setCurrentIndex(result.sceneIndex);
      setLastReason(result.reason ?? '');
      const next = list[result.sceneIndex];
      if (next) {
        const media = mediaFor(next, true);
        if (media instanceof HTMLVideoElement) media.currentTime = 0;
      }
      // Nur die laufende Szene spielt. Ohne dieses Pausieren sammelte eine
      // 175-Szenen-Show bis zu 175 gleichzeitig dekodierende <video>-Elemente
      // (Decoder-Limit, rAF-Einbrüche).
      const keep = new Set<string>([next?.src ?? '']);
      const prevSrc = prevSrcRef.current;
      if (prevSrc) keep.add(prevSrc);
      // Nächste Banknachbarin vorladen (Näherung – welche Szene die Regie
      // wirklich wählt, hängt von den Features beim Wechsel ab): bei
      // 18–32-MB-Clips ist die Folgeszene sonst nach dem 0,8-s-Crossfade schwarz.
      const upcoming = list[(result.sceneIndex + 1) % Math.max(1, list.length)];
      if (upcoming) {
        keep.add(upcoming.src);
        mediaFor(upcoming, false);
      }
      for (const [src, media] of mediaRef.current) {
        if (media instanceof HTMLVideoElement && !keep.has(src)) {
          media.pause();
          media.removeAttribute('src');
          media.load();
          media.remove();
          mediaRef.current.delete(src);
        }
      }
    }
  }, [mediaFor, sessionSeed, ensureAutopilot]);

  const draw = useCallback((ctx: CanvasRenderingContext2D, width: number, height: number): boolean => {
    if (!playingRef.current) return false;
    const list = scenesRef.current;
    const index = stateRef.current.index;
    const scene = list[Math.min(Math.max(index, 0), list.length - 1)];
    if (!scene) return false;

    const elapsedS = Math.max(0, (clockNow() - stateRef.current.startedAtMs) / 1000);
    const fadeS = Math.max(0.01, directedFadeRef.current ?? 0.8);
    // Angehalten (Reduced-Motion): kein Crossfade – die Szene steht voll deckend,
    // damit aufeinanderfolgende Frames identisch sind.
    const fade = frozenRef.current ? 1 : Math.min(1, elapsedS / fadeS);
    const prevSrc = prevSrcRef.current;
    if (prevSrc && fade < 1) {
      const prev = mediaRef.current.get(prevSrc);
      if (prev) coverFit(ctx, prev, width, height, 1);
    }
    const media = mediaFor(scene, true);
    if (!media) return false;
    // Video erst zeigen, wenn ein Bild dekodiert ist (sonst schwarzer Blitz).
    if (media instanceof HTMLVideoElement && media.readyState < 2) return false;
    return coverFit(ctx, media, width, height, fade);
  }, [clockNow, mediaFor]);

  /**
   * VISUAL-P1-008: derselbe Show-Frame wie `draw`, aber für den WebGL-Renderer.
   * Die Medien werden als Textur hochgeladen statt per `drawImage` gezeichnet;
   * `fade` steuert den Crossfade von der vorherigen zur aktuellen Szene.
   */
  const frame = useCallback((): { current: ShowMedia | null; previous: ShowMedia | null; fade: number; blend?: number; topOpacity?: number } => {
    if (!playingRef.current) return { current: null, previous: null, fade: 1 };
    const list = scenesRef.current;
    const index = stateRef.current.index;
    const scene = list[Math.min(Math.max(index, 0), list.length - 1)];
    if (!scene) return { current: null, previous: null, fade: 1 };

    const elapsedS = Math.max(0, (clockNow() - stateRef.current.startedAtMs) / 1000);
    const ap = autopilotRef.current;
    const fadeS = directedFadeRef.current ?? ap?.currentPhase.show.fadeS ?? 0.8;
    // Angehalten (Reduced-Motion): die Szene steht voll deckend (kein Crossfade).
    const fade = frozenRef.current ? 1 : fadeS <= 0 ? 1 : Math.min(1, elapsedS / fadeS);
    const prevSrc = prevSrcRef.current;
    // V8.2: nach dem Crossfade bleibt die vorherige Szene nur dann als Geisterebene, wenn der Regisseur es plant.
    const layer = ap && !frozenRef.current ? ap.frame.layer : null;
    const ghost = fade >= 1 && !!layer && layer.needsPrevious && layer.topOpacity > 0;
    const previous = prevSrc && (fade < 1 || ghost) ? mediaRef.current.get(prevSrc) ?? null : null;
    const mixing = fade < 1 ? { blend: 0, topOpacity: 1 - fade } : ghost && layer ? { blend: blendIndex(layer.mode), topOpacity: layer.topOpacity } : {};
    const media = mediaFor(scene, true);
    // Video erst zeigen, wenn ein Bild dekodiert ist (sonst schwarzer Blitz).
    if (!media || (media instanceof HTMLVideoElement && media.readyState < 2)) {
      return { current: null, previous, fade, ...mixing };
    }
    return { current: media, previous, fade, ...mixing };
  }, [clockNow, mediaFor]);

  /** Clips der Show zu einem mp4 zusammenführen (ffmpeg, serverseitig). */
  const mergeShow = useCallback(async () => {
    const clips = mergeableClips(scenesRef.current);
    if (clips.length === 0) {
      setError('Keine Clips in der Show – Standbilder kann ffmpeg hier nicht zusammenführen.');
      return;
    }
    setBusy('SHOW ZUSAMMENFÜHREN …');
    setError('');
    try {
      const resp = await fetch('/api/ai/vision/show/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clips: clips.map((s) => (s.src.startsWith('data:') ? { dataUri: s.src, label: s.label } : { url: s.src, label: s.label })),
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.status !== 'success' || !(data?.videoUrl || data?.video)) {
        throw new Error(String(data?.message || data?.error || `HTTP ${resp.status}`));
      }
      const store = data?.store === 'r2' ? 'R2' : data?.store === 'local' ? 'lokal (Server)' : 'direkt';
      setMergedStore(`${store} · ${clips.length} Clips${data?.bytes ? ` · ${(data.bytes / 1_048_576).toFixed(1)} MB` : ''}`);
      setMergedUrl(String(data.videoUrl || data.video));
    } catch (e) {
      setError((e as Error).message.slice(0, 200));
    } finally {
      setBusy('');
    }
  }, []);

  // Aufräumen: laufende Videos stoppen und die versteckten Elemente entfernen.
  useEffect(() => () => {
    for (const media of mediaRef.current.values()) {
      if (media instanceof HTMLVideoElement) {
        try { media.pause(); } catch { /* ignore */ }
        media.remove();
      }
    }
    mediaRef.current.clear();
  }, []);

  const summary = useMemo(() => summarizeShow(scenes), [scenes]);

  return {
    scenes,
    summary,
    playing,
    currentIndex,
    currentLabel: scenes[currentIndex]?.label ?? '',
    lastReason,
    busy,
    error,
    mergedUrl,
    mergedStore,
    addScene,
    removeScene,
    clearShow,
    startShow,
    stopShow,
    setFrozen,
    tick,
    autopilot: () => autopilotRef.current,
    draw,
    frame,
    mergeShow,
  };
}

function performanceNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
