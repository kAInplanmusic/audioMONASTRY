/** dropMONK – React Context & State Management
 * ===========================================
 * Zentrale State für Drop-UI · inkl. Pad-Parameter (pit/lvl/len), Loop-Level, Quantization
 * Session-Persistenz über writePluginSettings/readPluginSettings.
 * dropMONK spielt nichts selbst auf Main: jeder Drop geht als Vorschlag an den DJ.
 */

import React, { createContext, useContext, useState, useCallback, useEffect } from 'react';
import type { DropProfile, GeneratedDropProfile, DropPreset } from '../core/drop';
import type { AudioContext as DropAudioContextState } from '../core/drop';
import {
  dropPresetStore,
  dropContextAnalyzer,
  aiDropGenerator,
  mixerBridge,
  clockBridge,
  getDropAudioAdapter,
  requestAudioDrop,
  audioDropProfile,
  isAudioDropProfile,
  projectKeyForDrop,
} from '../core/drop';
import type { AudioDropProfile } from '../core/drop';
import { readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { attachDropBridges } from '../utils/dropAudioBridge';
import { padSoundOf } from '../core/drop/dropPlanner';
import type { DropPlan, DeskNow, DeskNowTitle } from '../core/session/djHandoff';
import { acceptHandoff, proposeDrop } from '../utils/djHandoffClient';
import { readStoredAnalysis } from '../utils/audioAnalyzer';
import { webRTCManager } from '../utils/WebRTCManager';
import { readProjectTimeSignature } from '../core/session/projectTimeSignature';

export type DropMode = 'live' | 'generator' | 'dj_transition';

/** Pad Categories gemäß Spec (drp.<cat>) */
export type PadCategory = 'all' | 'buildup' | 'breakdown' | 'transition' | 'fill' | 'tops' | 'ai' | 'preset' | 'audio' | 'loop';

/** Quantization Levels gemäß Spec (drp.q) */
export type QuantizationLevel = 'instant' | '1/4' | '1/2' | '1bar' | '2bar' | '4bar';

/** Pad Parameter-State (drp.<cat>.N.pit/lvl/len) */
export interface PadParameters {
  pitch: number;  // -2 .. +2 (Semitone, 0 = original)
  level: number;  // 0 .. 1 (Gain)
  length: number; // 0 .. 1 (Normalized Länge für Loops)
}

/** Gemeinsamer Stand von dropMONK in der Session. */
interface DropPluginSettings {
  quantization: QuantizationLevel;
  padParameters: Record<string, PadParameters>;
  /** LOOP: das Pad läuft als Schleife, bis der DJ ■ drückt. */
  loopState: { enabled: boolean };
  /** Vorschläge von selbst erzeugen. */
  autoDrops: boolean;
}

/** QUANT in Schlägen (0 = sofort). */
const QUANT_BEATS: Record<QuantizationLevel, number> = { instant: 0, '1/4': 1, '1/2': 2, '1bar': 4, '2bar': 8, '4bar': 16 };
const NEUTRAL_PAD: PadParameters = { pitch: 0, level: 1, length: 1 };
/** Gleiches Pad, gleicher Klang (Vorhören = Main). */
const seedOf = (text: string) => { let h = 0x811c9dc5; for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0; return h; };
/** Tempo, zu dem ein Pad passen muss: der laufende Titel, sonst das Projekt. */
function deskTempo(desk: DeskNow | null): number {
  const live = desk?.titles.find((t) => t.playing), facts = live && readStoredAnalysis(live.url);
  return live && facts?.bpm ? Math.max(30, Math.min(300, facts.bpm * live.rate)) : desk?.bpm ?? clockBridge.getClockState().bpm;
}

interface ChatMessage {
  id: string;
  sender: 'user' | 'ai';
  text: string;
  timestamp: number;
  generatedProfile?: GeneratedDropProfile;
  confidence?: number;
}

export interface DropContextType {
  // State
  mode: DropMode;
  selectedProfile: DropProfile | null;
  suggestedProfiles: DropProfile[];
  aiSuggestions: GeneratedDropProfile[];
  chatHistory: ChatMessage[];
  /** Letzte Meldung zum Einreichen beim DJ (leer = nichts). */
  dropStatus: string;
  presets: DropPreset[];
  favorites: DropPreset[];
  /** DROP-P1-001: hoerbare KI-Drops (Audio in der Bibliothek, Pad im Raster). */
  audioDrops: AudioDropProfile[];
  audioDropBusy: boolean;
  /** Letzte Status-/Fehlermeldung der Audio-Erzeugung (leer = nichts). */
  audioDropStatus: string;
  /** drp.q: Quantization Level */
  quantization: QuantizationLevel;
  /** drp.<cat>.N.pit/lvl/len: Pad Parameters per category */
  padParameters: Record<string, PadParameters>;
  loop: boolean;
  autoDrops: boolean;

  // Actions
  setMode: (mode: DropMode) => void;
  selectProfile: (profile: DropProfile) => void;
  generateDrop: (prompt: string) => Promise<void>;
  /** DROP-P1-001: Audio-Drop mit xl-turbo (RP3) im Tempo/Tonart des Projekts. */
  generateAudioDrop: (prompt: string, bars?: 4 | 8 | 16) => Promise<void>;
  /** Pad so, wie es der DJ bekäme (Vorhören und Einreichen rechnen denselben Plan). */
  padPlan: (profile: DropProfile, padKey: string) => DropPlan;
  /** Beim DJ einreichen; ist der Halter selbst der DJ, spielt es gleich. */
  submitDrop: (title: string, detail: string, plan: DropPlan) => Promise<boolean>;
  submitCrossfade: (from: DeskNowTitle, to: DeskNowTitle, bars: number) => Promise<boolean>;
  savePreset: (profile: DropProfile, name: string, tags?: string[]) => Promise<void>;
  loadPreset: (id: string) => Promise<void>;
  toggleFavorite: (presetId: string) => Promise<void>;
  addChatMessage: (text: string, sender: 'user' | 'ai', profile?: GeneratedDropProfile) => void;
  clearChat: () => void;
  /** drp.pit/lvl/len: Setze Pad Parameter (drp.<cat>.N.pit/lvl/len) */
  setPadParameter: (category: PadCategory, padIndex: number, param: 'pitch' | 'level' | 'length', value: number) => void;
  /** drp.q: Setze Quantization */
  setQuantization: (level: QuantizationLevel) => void;
  setLoop: (on: boolean) => void;
  setAutoDrops: (on: boolean) => void;
}

const DropContext = createContext<DropContextType | undefined>(undefined);

export const DropProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [mode, setMode] = useState<DropMode>('live');
  const [selectedProfile, setSelectedProfile] = useState<DropProfile | null>(null);
  const [suggestedProfiles, setSuggestedProfiles] = useState<DropProfile[]>([]);
  const [aiSuggestions, setAiSuggestions] = useState<GeneratedDropProfile[]>([]);
  const [dropStatus, setDropStatus] = useState('');
  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [presets, setPresets] = useState<DropPreset[]>([]);
  const [favorites, setFavorites] = useState<DropPreset[]>([]);
  const [audioDrops, setAudioDrops] = useState<AudioDropProfile[]>([]);
  const [audioDropBusy, setAudioDropBusy] = useState(false);
  const [audioDropStatus, setAudioDropStatus] = useState('');

  // drp.q: Quantization Level
  const [quantization, setQuantizationState] = useState<QuantizationLevel>(() => {
    const settings = readPluginSettings('drop') as DropPluginSettings | null;
    return settings?.quantization ?? '4bar';
  });
  // drp.<cat>.N.pit/lvl/len: Pad Parameters per category
  const [padParameters, setPadParameters] = useState<Record<string, PadParameters>>(() => {
    const settings = readPluginSettings('drop') as DropPluginSettings | null;
    return settings?.padParameters ?? {};
  });
  const [loop, setLoop] = useState(() => (readPluginSettings('drop') as DropPluginSettings | null)?.loopState?.enabled === true);
  const [autoDrops, setAutoDrops] = useState(() => (readPluginSettings('drop') as DropPluginSettings | null)?.autoDrops !== false);

  // J4: Session-Stand live übernehmen (Automation von Pad-Pegel/-Pitch/-Länge,
  // Undo/Redo, anderer Halter); Pad-Parameter wirken beim nächsten Einreichen.
  useLivePluginSettings<DropPluginSettings>('drop', (s) => {
    if (s.quantization) setQuantizationState(s.quantization);
    if (s.padParameters && typeof s.padParameters === 'object') setPadParameters(s.padParameters);
    if (s.loopState && typeof s.loopState === 'object') setLoop(s.loopState.enabled === true);
    if (typeof s.autoDrops === 'boolean') setAutoDrops(s.autoDrops);
  });

  useEffect(() => {
    writePluginSettings('drop', { quantization, padParameters, loopState: { enabled: loop }, autoDrops });
  }, [quantization, padParameters, loop, autoDrops]);

  /** Setze Pad Parameter (drp.<cat>.N.pit/lvl/len) */
  const setPadParameter = useCallback((category: PadCategory, padIndex: number, param: 'pitch' | 'level' | 'length', value: number) => {
    const key = `${category}_${padIndex}`;
    setPadParameters((prev) => ({
      ...prev,
      [key]: {
        ...prev[key] ?? NEUTRAL_PAD,
        [param]: value,
      },
    }));
  }, []);

  /** Setze Quantization (drp.q) */
  const setQuantization = useCallback((level: QuantizationLevel) => {
    setQuantizationState(level);
  }, []);

  /** Realer Mix-Zustand (BPM, aktive Plugins, Kanäle, Energie + FFT-Spektrum). */
  const captureMixContext = useCallback((): DropAudioContextState => {
    const channels = mixerBridge.getCurrentMixerState().map((ch) => ({
      id: ch.id,
      level: ch.level,
      isMuted: ch.muted,
      isPanned: ch.pan,
      isSoloed: ch.soloed,
    }));

    // SSOT DSP-P2-003: echte FFT-Bänder, wenn ein Analyser liefert; ohne Audio
    // (Headless/Test/Plugin OFF) unverändert der Pegel-Weg über die Kanal-Fader.
    const energy = mixerBridge.getEnergyState();

    return dropContextAnalyzer.analyzeCurrentMix(
      clockBridge.getClockState().bpm,
      getDropAudioAdapter()?.getActivePluginIds() ?? [],
      channels,
      // Im Spektrum-Fall bleibt die Energie bewusst ungesetzt: der Analyzer
      // rechnet sie dann aus den Bändern (energySource 'spectrum') und nennt
      // die Herkunft. Im Pegel-Fall wird der bisherige Wert durchgereicht.
      energy.source === 'spectrum' ? undefined : energy.energy,
      undefined,
      readProjectTimeSignature(),
      energy.spectrum,
    );
  }, []);

  // Initialize
  useEffect(() => {
    // Bridges an die audioEngine hängen (Mixer lesen, Clock).
    const detachBridges = attachDropBridges();

    const init = async () => {
      await dropPresetStore.initialize();
      const allPresets = await dropPresetStore.listPresets();
      const favs = await dropPresetStore.getFavorites();
      setPresets(allPresets);
      setFavorites(favs);

      // Vorschläge aus dem realen Mix-Zustand ableiten.
      const scored = dropContextAnalyzer.suggestDropProfiles(captureMixContext(), 5);
      setSuggestedProfiles(scored.map((s) => s.profile));
    };

    init().catch(console.error);

    return () => {
      detachBridges();
    };
  }, [captureMixContext]);

  const selectProfile = useCallback((profile: DropProfile) => {
    setSelectedProfile(profile);
  }, []);

  // Deklaration VOR generateDrop verhindert den Use-before-declare-Fehler.
  const addChatMessage = useCallback(
    (text: string, sender: 'user' | 'ai', profile?: GeneratedDropProfile) => {
      const message: ChatMessage = {
        id: `msg_${Date.now()}`,
        sender,
        text,
        timestamp: Date.now(),
        generatedProfile: profile,
        confidence: profile?.confidence,
      };
      setChatHistory((prev) => [...prev.slice(-20), message]); // Keep last 20 messages
    },
    []
  );

  const generateDrop = useCallback(async (prompt: string) => {
    try {
      const context = captureMixContext();

      const generated = await aiDropGenerator.generateDropProfile({
        context,
        userPrompt: prompt,
        style: 'moderate',
      });

      setAiSuggestions((prev) => [...prev.slice(-2), generated]);
      addChatMessage(
        prompt,
        'user'
      );
      addChatMessage(
        `Generated "${generated.name}" (confidence: ${(generated.confidence * 100).toFixed(0)}%)`,
        'ai',
        generated
      );

      setSelectedProfile(generated);
    } catch (err) {
      console.error('Drop generation failed:', err);
      addChatMessage(
        `Error: ${err instanceof Error ? err.message : 'Generation failed'}`,
        'ai'
      );
    }
  }, [captureMixContext, addChatMessage]);

  /**
   * DROP-P1-001: hoerbarer Drop. Tempo aus der Master-Clock (ClockBridge),
   * Tonart aus dem Mixer-Stand der Session (gleich auf allen Geraeten). Der
   * Server prueft den Lock (nur Halter), nutzt seinen Cache und legt das
   * Ergebnis still in die Bibliothek; hier entsteht nur das Pad.
   */
  const generateAudioDrop = useCallback(async (prompt: string, bars: 4 | 8 | 16 = 8) => {
    const text = prompt.trim();
    if (!text) return;
    setAudioDropBusy(true);
    setAudioDropStatus('Audio-Drop wird erzeugt (xl-turbo, RP3) …');
    try {
      const bpm = clockBridge.getClockState().bpm;
      const key = projectKeyForDrop((readPluginSettings('mixer') as { desk?: { key?: unknown } } | null)?.desk?.key);
      const result = await requestAudioDrop(
        { prompt: text, bpm, key, bars },
        { onStatus: setAudioDropStatus },
      );
      const profile = audioDropProfile(result, text);
      setAudioDrops((prev) => [...prev.filter((p) => p.id !== profile.id).slice(-7), profile]);
      setSelectedProfile(profile);
      setAudioDropStatus(`${result.cached ? 'Aus dem Cache' : 'Erzeugt'}: „${result.name}" – in der Bibliothek, Pad unter „KI & Presets".`);
    } catch (err) {
      setAudioDropStatus(`Audio-Drop fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAudioDropBusy(false);
    }
  }, []);

  const padPlan = useCallback((profile: DropProfile, padKey: string): DropPlan => {
    const bpm = deskTempo(webRTCManager.getHandoff().desk), { pitch, level, length } = padParameters[padKey] ?? NEUTRAL_PAD;
    const sound = padSoundOf(profile, bpm, isAudioDropProfile(profile) ? profile.audio.url : undefined);
    return { kind: 'pad', seed: seedOf(profile.id), bpm, sound, pitch, level, length, loop, quantizeBeats: QUANT_BEATS[quantization] };
  }, [padParameters, loop, quantization]);

  const submitDrop = useCallback(async (title: string, detail: string, plan: DropPlan): Promise<boolean> => {
    const { entry, error } = await proposeDrop({ title, detail, plan });
    if (!entry) { setDropStatus(error ?? ''); return false; }
    // Wer selbst auflegt, hat mit dem Knopf schon Ja gesagt.
    const own = webRTCManager.isMainOutOwner ? await acceptHandoff(entry) : null;
    setDropStatus(own ?? (webRTCManager.isMainOutOwner ? `„${title}“ kommt.` : `„${title}“ liegt beim DJ – er entscheidet.`));
    return !own;
  }, []);

  const submitCrossfade = useCallback((from: DeskNowTitle, to: DeskNowTitle, bars: number) => {
    const ref = ({ channel, url, name }: DeskNowTitle) => ({ channel, url, name });
    return submitDrop(`${from.name} → ${to.name}`, `Übergang über ${bars} Takte`, { kind: 'crossfade', from: ref(from), to: ref(to), bars });
  }, [submitDrop]);

  const savePreset = useCallback(async (profile: DropProfile, name: string, tags?: string[]) => {
    try {
      const preset = await dropPresetStore.savePreset(profile, name, tags);
      setPresets((prev) => [...prev, preset]);
      addChatMessage(`Saved preset: "${name}"`, 'ai');
    } catch (err) {
      console.error('Save failed:', err);
    }
  }, [addChatMessage]);

  const loadPreset = useCallback(async (id: string) => {
    try {
      const preset = await dropPresetStore.loadPreset(id);
      if (preset) {
        setSelectedProfile(preset.profile);
        await dropPresetStore.recordUsage(id);
      }
    } catch (err) {
      console.error('Load failed:', err);
    }
  }, []);

  const toggleFavorite = useCallback(async (presetId: string) => {
    try {
      await dropPresetStore.toggleFavorite(presetId);
      const favs = await dropPresetStore.getFavorites();
      setFavorites(favs);
    } catch (err) {
      console.error('Favorite toggle failed:', err);
    }
  }, []);

  const clearChat = useCallback(() => {
    setChatHistory([]);
  }, []);

  const value: DropContextType = {
    mode,
    selectedProfile,
    suggestedProfiles,
    aiSuggestions,
    chatHistory,
    dropStatus,
    presets,
    favorites,
    audioDrops,
    audioDropBusy,
    audioDropStatus,
    quantization,
    padParameters,
    loop,
    autoDrops,
    setMode,
    selectProfile,
    generateDrop,
    generateAudioDrop,
    padPlan,
    submitDrop,
    submitCrossfade,
    savePreset,
    loadPreset,
    toggleFavorite,
    addChatMessage,
    clearChat,
    setPadParameter,
    setQuantization,
    setLoop,
    setAutoDrops,
  };

  return <DropContext.Provider value={value}>{children}</DropContext.Provider>;
};

export const useDropContext = (): DropContextType => {
  const ctx = useContext(DropContext);
  if (!ctx) {
    throw new Error('useDropContext must be used within DropProvider');
  }
  return ctx;
};
