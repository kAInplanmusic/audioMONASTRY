// ============================================================================
// audioMONASTRY – Einheitliches Datenmodell
// ----------------------------------------------------------------------------
// `TrackType` bleibt als Signal-Bus-Codierung (channel1..8) erhalten, damit alle
// bestehenden Presets, Komponenten und die Thread-/Harware-Verkabelung weiter
// funktionieren. ZUSÄTZLICH führen wir die SEMANTISCHEN Rollen ein, die die
// semantische Bedeutung jeder Spur explizit machen (kick, hat, clap, bass, ...).
//
// So werden types.ts, audioEngine.ts, Validatoren, Presets und alle Terminals
// konsistent. Kanal-Nummer → Bus-Index, Rolle → klangerzeugendes Modul.
// ============================================================================

// --- Spur (Bus) als bestehende Codierung ---
/** Leitungen der acht Klangquellen (Plugins); nur sie haben Step-Muster. */
export type SourceTrack =
  | 'channel1'
  | 'channel2'
  | 'channel3'
  | 'channel4'
  | 'channel5'
  | 'channel6'
  | 'channel7'
  | 'channel8';

/**
 * Leitungen der acht Pultkanäle (Betreiber 2026-12-30: „die sind zum Mischen da und nicht
 * irgendwelche Plugins"): Pultkanal 1..8 = channel9..channel16, nur für Titel.
 */
export type DeskTrack =
  | 'channel9'
  | 'channel10'
  | 'channel11'
  | 'channel12'
  | 'channel13'
  | 'channel14'
  | 'channel15'
  | 'channel16';

export type TrackType = SourceTrack | DeskTrack;

// Semantische Rollen – legen fest, WELCHE Klangerzeugung pro Spur läuft.
// UI2-P0-001 (2026-10-06): Die 8 Kanäle sind je EINER Quelle fest zugeordnet
// (1 drop · 2 song · 3 drumsampler · 4 syntisampler · 5 instru · 6 voice ·
// 7 sound · 8 stem). Die Rollen unten sind die Klang-Defaults der V2-Sink-
// Engine und müssen mit `ROLE_VOICE`/`ROLE_FREQ` in V2SinkEngine deckungsgleich
// bleiben (Wächter: tests/v2SyncMirror.test.ts).
export type TrackRole =
  | 'kick'      // Membran/Punch-Drum        → channel1 (drop)
  | 'hat'       // Hi-Hat / Metall           → channel3 (drumsampler)
  | 'clap'      // Klatsche / Noise          → channel3 (drumsampler)
  | 'perc'      // Percussion / perkussiv    → channel5 (instru)
  | 'snare'     // Snare / Stack             → channel4 (syntisampler)
  | 'tom'       // Tom / Mids                → channel4 (syntisampler)
  | 'bass'      // Bassline / MonoSynth      → channel8 (stem)
  | 'lead';     // Lead / Melodie            → channel2/6/7 (song/voice/sound)

const SOURCE_ROLE_MAP: Record<SourceTrack, TrackRole> = {
  channel1: 'kick',
  channel2: 'lead',
  channel3: 'hat',
  channel4: 'snare',
  channel5: 'perc',
  channel6: 'lead',
  channel7: 'lead',
  channel8: 'bass',
};

/** Die acht Quell-Leitungen (Muster, Aufnahme, Raster). */
export const ALL_TRACKS: SourceTrack[] = ['channel1','channel2','channel3','channel4','channel5','channel6','channel7','channel8'];
/** Die acht Pult-Leitungen, Index = Pultkanal. */
export const DESK_TRACKS: DeskTrack[] = ['channel9','channel10','channel11','channel12','channel13','channel14','channel15','channel16'];
/** Alle Leitungen der Audio-Engine. */
export const BUS_TRACKS: TrackType[] = [...ALL_TRACKS, ...DESK_TRACKS];
const SOURCE_TRACK_SET: ReadonlySet<string> = new Set(ALL_TRACKS);
export const isBusTrack = (v: unknown): v is TrackType => (BUS_TRACKS as readonly unknown[]).includes(v);
export const isSourceTrack = (track: string): track is SourceTrack => SOURCE_TRACK_SET.has(track);

/** Liefert die Rolle einer Spur. */
export const roleOf = (track: TrackType): TrackRole => isSourceTrack(track) ? SOURCE_ROLE_MAP[track] : 'lead';

// --- Patterns (16 Steps) mit semantischer Kompatibilität ---
export interface Patterns {
  channel1: boolean[];
  channel2: boolean[];
  channel3: boolean[];
  channel4: boolean[];
  channel5: boolean[];
  channel6: boolean[];
  channel7: boolean[];
  channel8: boolean[];
}

/** Erzeugt leere Patterns (16 steps je Spur). */
export const emptyPatterns = (): Patterns => ({
  channel1: Array(16).fill(false),
  channel2: Array(16).fill(false),
  channel3: Array(16).fill(false),
  channel4: Array(16).fill(false),
  channel5: Array(16).fill(false),
  channel6: Array(16).fill(false),
  channel7: Array(16).fill(false),
  channel8: Array(16).fill(false),
});

export interface TrackPreset {
  id: string;
  name: string;
  genre: string;
  bpm: number;
  key: string;
  description: string;
  patterns: Patterns;
  synthNotes: number[]; // Index maps to step, value represents pitch index in scale
  cutoff: number;
  resonance: number;
  delayTime: number;
  decay: number;
}

export const MUSIC_SCALES = {
  'A Minor Pentatonic': ['A2', 'C3', 'D3', 'E3', 'G3', 'A3', 'C4', 'D4'],
  'C Minor (Acid)': ['C2', 'Eb2', 'F2', 'G2', 'Bb2', 'C3', 'Eb3', 'F3'],
  'F# Phrygian': ['F#2', 'G2', 'A#2', 'B2', 'C#3', 'D3', 'E3', 'F#3'],
};

// --- spatialMONK (WhitePaper: Abschnitt 7 Presets & State) ---

type SpatialQuality = 'low' | 'medium' | 'high';

/** Eine räumlich platzierbare Quelle im spatialMONK-Scene-Modell. */
export interface SpatialSource {
  id: number;
  name: string;
  /** Azimut in Grad: -90 links, 0 vorne, +90 rechts. */
  az: number;
  /** Elevation in Grad (aktuell analytisch, HRTF folgt). */
  el: number;
  /** Distanz (≥ 0), steuert Dämpfung + Distanz-Lowpass. */
  dist: number;
  /** Quell-Gain 0..1.5. */
  gain: number;
  muted: boolean;
  /** UI-Farbe (optional, sonst automatisch). */
  color?: string;
  /** Optionale Spur-Kopplung für den Legacy-Audio-Pfad. */
  track?: TrackType;
}

interface SpatialGlobalState {
  quality: SpatialQuality;
  listenerRot: number;
  masterGain: number;
  hrtf: string;
  /** Ausgabe-Layout (SPATIAL_SETUPS-ID, z. B. '2.0', '4.1', '24.2'). */
  layout?: string;
}

export interface SpatialSceneState {
  version: 'spatialMONK-v1';
  global: SpatialGlobalState;
  sources: SpatialSource[];
}

/** Migriert ein altes Spatial-Monk-Preset auf das neue Scene-Format. */
export function migrateLegacySpatialPreset(old: any): SpatialSceneState {
  const legacySources = Array.isArray(old?.sources) ? old.sources : Array.isArray(old?.nodes) ? old.nodes : [];
  const sources: SpatialSource[] = legacySources.map((s: any, i: number) => ({
    id: Number(s?.id ?? i + 1),
    name: String(s?.name ?? s?.label ?? `Quelle ${i + 1}`),
    az: Number(s?.az ?? (typeof s?.x === 'number' ? s.x * 90 : 0)),
    el: Number(s?.el ?? 0),
    dist: Number(s?.dist ?? (typeof s?.y === 'number' ? Math.max(0.2, 1.2 - s.y * 0.6) : 1.2)),
    gain: Number(s?.gain ?? s?.volume ?? 0.9),
    muted: Boolean(s?.muted ?? !s?.active),
    color: s?.color,
  }));
  return {
    version: 'spatialMONK-v1',
    global: {
      quality: old?.global?.quality === 'high' || old?.global?.quality === 'medium' ? old.global.quality : 'medium',
      listenerRot: Number(old?.global?.listenerRot ?? 0),
      masterGain: Number(old?.global?.masterGain ?? old?.masterGain ?? 1),
      hrtf: String(old?.global?.hrtf ?? 'default'),
      layout: String(old?.global?.layout ?? old?.setup ?? '10.0'),
    },
    sources,
  };
}
