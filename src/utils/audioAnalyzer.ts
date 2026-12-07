/**
 * audioMONASTRY – lokale Audio-Analyse (kein API, kein extra Workflow).
 * ---------------------------------------------------------------
 * Analysiert ein Lied direkt im Browser via Web Audio API (Offline-Deckodierung):
 *   - BPM (Onset-Detection + Autokorrelation)
 *   - Key (Chromagramm + Krumhansl-Schmuckler-Template → Camelot)
 *   - Energy / Danceability / Loudness / Spectral Flux
 *
 * Ergebnis wird pro URL gecached (in-Memory und optional localStorage/Supabase).
 */

import { createAnalysisAudioContext } from './audioContextFactory';
import { storageGet, storageSet } from './storage';

// Typdefinitionen für Track-Analyse
export interface WaveformData {
  points: number[];
  duration: number;
  sampleRate: number;
}

export interface TrackAnalysis {
  bpm: number;
  key: string;          // z.B. "Am"
  camelot: string;      // z.B. "8A"
  energy: number;       // 0..1
  danceability: number; // 0..1
  loudness: number;     // RMS-ähnlich in dB
  duration: number;     // Sekunden
  flux: number;         // Spectral Flux (0..~1)
  waveform?: WaveformData;
}

// Krumhansl-Schmuckler Major/Minor Key-Profile (12 Halbtöne, C als Basis).
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
// Camelot-Wheel pro Halbton (Index 0 = C) für Major/Minor.
const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['8A', '3A', '10A', '5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A'];

let analysisCache: Record<string, TrackAnalysis> = {};

/**
 * Lädt Audio-Analyse aus Supabase (falls implementiert).
 * Prüft zuerst den lokalen Cache, dann den Server.
 */
export async function loadAnalysisFromSupabase(url: string): Promise<TrackAnalysis | null> {
  // Lokaler Cache prüfen
  if (analysisCache[url]) return analysisCache[url];
  
  // LocalStorage prüfen
  try {
    const cached = storageGet(`am_analysis_${btoa(url)}`);
    if (cached) {
      const parsed = JSON.parse(cached) as TrackAnalysis;
      analysisCache[url] = parsed;
      return parsed;
    }
  } catch { /* ignore */ }
  
  // Supabase prüfen
  try {
    const sb = await getSupabase();
    if (sb) {
      const { data, error } = await sb.from('track_analyses').select('*');
      if (!error && data) {
        const analysis = data.find((row: any) => row.url === url) as TrackAnalysis | undefined;
        if (analysis) {
          analysisCache[url] = analysis;
          return analysis;
        }
      }
    }
  } catch (e) {
    console.warn('Supabase-Analyse-Laden fehlgeschlagen:', e);
  }
  
  return null;
}

/**
 * Speichert Audio-Analyse in Supabase (falls implementiert).
 */
export async function saveAnalysisToSupabase(
  url: string,
  analysis: TrackAnalysis
): Promise<boolean> {
  try {
    const sb = await getSupabase();
    if (sb) {
      const { error } = await sb.from('track_analyses').upsert({
        url,
        ...analysis,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      if (error) {
        console.warn('Supabase-Analyse-Speichern fehlgeschlagen:', error);
        return false;
      }
    }
  } catch (e) {
    console.warn('Supabase-Analyse-Speichern fehlgeschlagen:', e);
  }
  
  // Lokaler Cache aktualisieren
  analysisCache[url] = analysis;
  try {
    storageSet(`am_analysis_${btoa(url)}`, JSON.stringify(analysis));
  } catch { /* ok */ }
  
  return true;
}

/** Lädt den Supabase-Client dynamisch. */
let supabase: {
  from: (table: string) => any;
} | null = null;

async function getSupabase() {
  if (supabase) return supabase;
  if (typeof window === 'undefined' || !window.supabase) return null;
  supabase = window.supabase;
  return supabase;
}

/** Wandelt einen Key-Namen (z. B. "A-Moll", "C#m", "G-Dur", "E") in Camelot um. */
export function pitchToCamelot(keyName: string): string {
  if (!keyName) return '8B';
  const normalized = keyName.trim().toUpperCase().replace(/[♯#]/g, '#').replace(/[♭B]/g, 'b');
  // Parsing: "A-MOLL" / "AM" / "A#M" / "GM" / "GM" / "F#" etc.
  let root = normalized[0] || 'C';
  if (normalized[1] === '#' || normalized[1] === 'B') {
    root += normalized[1];
  }
  const isMinor = /M$|MINOR|MOLL/.test(normalized);
  const idx = KEY_NAMES.indexOf(root);
  if (idx === -1) return '8B';
  return isMinor ? CAMELOT_MINOR[idx] : CAMELOT_MAJOR[idx];
}

/** Lädt und dekodiert eine Audio-Datei (offline, ohne Wiedergabe). */
async function fetchAudioBuffer(url: string): Promise<AudioBuffer | null> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Audio nicht lesbar: ${url}`);
  const ab = await res.arrayBuffer();
  // Wir nutzen einen normalen AudioContext nur zum Offline-Dekodieren
  // (decodeAudioData) und schliessen ihn danach – keine sichtbare Wiedergabe.
  const dec = createAnalysisAudioContext();
  if (!dec) return null;
  try {
    const buf = await decode(dec, ab);
    dec.close?.();
    return buf;
  } catch (e) {
    dec.close?.();
    throw e;
  }
}

function decode(ctx: AudioContext, ab: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    const fn = ctx.decodeAudioData.bind(ctx);
    fn(ab, resolve, reject);
  });
}

/** Reduziert mono, alle Kanäle gemittelt. */
function toMonoMono(buffer: AudioBuffer, maxSec = 180): { ch: Float32Array; sr: number; duration: number } {
  const sr = buffer.sampleRate;
  const duration = buffer.duration;
  let len = Math.floor(sr * Math.min(duration, maxSec));
  const n = Math.min(buffer.numberOfChannels, 8);
  const ch = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    let s = 0;
    for (let c = 0; c < n; c++) s += buffer.getChannelData(c)[i] || 0;
    ch[i] = s / n;
  }
  return { ch, sr, duration };
}

/** Spectral-Flux an allen Windows via FFT (vereinfacht: Frame-Energie-Differenz). */
function computeFlux(ch: Float32Array, sr: number): Float32Array {
  const hop = Math.floor(sr / 43); // ~43 fps Fenster-Rate
  const win = 1024;
  const flux: number[] = [];
  let prev = 0;
  for (let i = 0; i + win < ch.length; i += hop) {
    let e = 0;
    for (let k = 0; k < win; k++) {
      const v = ch[i + k];
      e += v * v;
    }
    e = Math.sqrt(e / win);
    flux.push(Math.max(0, e - prev));
    prev = e;
  }
  return new Float32Array(flux);
}

/** BPM via Onset-Autokorrelation des Spectral-Flux. */
function detectBpm(ch: Float32Array, sr: number): number {
  const flux = computeFlux(ch, sr);
  if (flux.length < 8) return 128;
  // Onset-Schwelle: Mittelwert + 1,2x Std.
  let m = 0;
  let n = 0;
  for (let i = 0; i < flux.length; i++) {
    m += flux[i];
    n++;
  }
  m = m / (n || 1);
  let s2 = 0;
  for (let i = 0; i < flux.length; i++) s2 += (flux[i] - m) * (flux[i] - m);
  const sd = Math.sqrt(s2 / (n || 1));
  const thresh = m + 1.4 * sd;

  const onsets: number[] = [];
  for (let i = 1; i < flux.length - 1; i++) {
    if (flux[i] > thresh && flux[i] >= flux[i - 1] && flux[i] >= flux[i + 1]) onsets.push(i);
  }
  const fps = 43.0; // Fenster pro Sekunde
  if (onsets.length < 3) return 128;

  // Intervalle zwischen Onsets → BPM-Kandidat (meist Klick-Periode *2 oder /2).
  const intervalCandidates: number[] = [];
  for (let a = 0; a < onsets.length; a++) {
    for (let b = a + 1; b < onsets.length; b++) {
      const sec = (onsets[b] - onsets[a]) / fps;
      if (sec < 0.15) continue;
      const rpm = 60 / sec;
      // Näherung auf plausible Range 60..240, harmonisch reduzieren (×2 / ÷2).
      let v = rpm;
      while (v > 240) v /= 2;
      while (v < 60) v *= 2;
      intervalCandidates.push(v);
    }
  }
  if (intervalCandidates.length === 0) return 128;
  // Histogramm über die Kandidaten (mit leichtem Binning).
  const w = 2.0; // BPM-Bin
  const hist = new Map<number, number>();
  for (const v of intervalCandidates) {
    const bin = Math.round(v / w) * w;
    hist.set(bin, (hist.get(bin) || 0) + 1);
  }
  let best = 128, bestCount = 0;
  hist.forEach((cnt, bpm) => {
    if (cnt > bestCount) {
      bestCount = cnt;
      best = bpm;
    }
  });
  return Math.round(best);
}

/** Key/Camelot via Chromagramm + Krumhansl-Schmuckler-Korrelation. */
function detectKey(ch: Float32Array, sr: number): { key: string; camelot: string } {
  // Chroma über das gesamte Signal, mithilfe einer festen FFT-Größe.
  // Wir nehmen einen zentralen Ausschnitt (erste ~45 s reichen typischerweise)
  // und bilden ein gewöhnliches FFT-Magnituden-Spektrum.
  const fftSize = 8192;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- bewusst beibehalten
  const binHz = sr / fftSize;
  const A4 = 440;
  const chroma = new Array(12).fill(0);

  const half = Math.floor(ch.length / 2);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- bewusst beibehalten
  const center = Math.floor(half / fftSize) * fftSize;

  // Zwei FFTs: erster + dritter Frequenzabschnitt des ersten ~Million-Samples.
  for (const offset of [0, Math.floor(half / 3)]) {
    if (offset + fftSize > ch.length) continue;
    // Einfache DFT (Goertzel-förmig) nur für die 12 Notenfrequenz-Klassen
    // im hörbaren Bereich – sehr lesbar und gut deterministisch.
    for (let pc = 0; pc < 12; pc++) {
      let e = 0;
      for (let oct = 36; oct <= 72; oct += 12) {
        const midi = oct + pc;
        const f = A4 * Math.pow(2, (midi - 69) / 12);
        if (f >= sr / 2) continue;
        let r = 0, im = 0;
        const ph = (-2 * Math.PI * f) / sr;
        for (let t = 0; t < fftSize; t += 2) {
          const idx = offset + t;
          if (idx >= ch.length) break;
          const v = ch[idx];
          r += v * Math.cos(ph * t);
          im += v * Math.sin(ph * t);
        }
        e += r * r + im * im;
      }
      chroma[pc] += e;
    }
  }
  const sum = chroma.reduce((a, b) => a + b, 0) || 1;
  for (let i = 0; i < 12; i++) chroma[i] = chroma[i] / sum;

  let bestScore = -1, bestIdx = 0, bestIsMinor = false;
  for (let shift = 0; shift < 12; shift++) {
    let sMaj = 0, sMin = 0;
    for (let i = 0; i < 12; i++) {
      const idx = (shift + i) % 12;
      sMaj += chroma[idx] * MAJOR_PROFILE[i];
      sMin += chroma[idx] * MINOR_PROFILE[i];
    }
    if (sMaj > bestScore) {
      bestScore = sMaj;
      bestIdx = shift;
      bestIsMinor = false;
    }
    if (sMin > bestScore) {
      bestScore = sMin;
      bestIdx = shift;
      bestIsMinor = true;
    }
  }
  const key = KEY_NAMES[bestIdx] + (bestIsMinor ? 'm' : '');
  const camelot = bestIsMinor ? CAMELOT_MINOR[bestIdx] : CAMELOT_MAJOR[bestIdx];
  return { key, camelot };
}

/** Energie/Danceability/Loudness aus dem Signal. */
function energyAndDance(ch: Float32Array, sr: number): { energy: number; danceability: number; loudness: number; flux: number } {
  let sumSq = 0, n = 0;
  for (let i = 0; i < ch.length; i += 4) {
    sumSq += ch[i] * ch[i];
    n++;
  }
  const rms = Math.sqrt(sumSq / (n || 1));
  const loudness = 20 * Math.log10(Math.max(rms, 1e-7));

  // Energy: RMS relativ zu Voll-Skala (0..1, weich skaliert).
  const energy = Math.max(0, Math.min(1, (rms * 4) / 0.9));

  // Spectral Flux als Danceability-Proxy (schnelle Transienten → tanzen).
  const fluxArr = computeFlux(ch, sr);
  let fluxSum = 0, fn = 0;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- bewusst beibehalten
  for (let i = 0; i < fluxArr.length; i++) {
    fluxSum += fluxArr[i];
    fn++;
  }
  const flux = fluxArr.length ? fluxSum / fluxArr.length : 0;
  const danceability = Math.max(0, Math.min(1, Math.min(1, flux * 40)));

  return { energy, danceability, loudness, flux };
}

/**
 * Komputiert Waveform-Daten für die Visualisierung.
 */
export async function computeWaveform(url: string, numPoints = 512): Promise<WaveformData | null> {
  try {
    const buf = await fetchAudioBuffer(url);
    if (!buf) return null;
    
    const { ch, sr, duration } = toMonoMono(buf, buf.duration);
    const points: number[] = [];
    const step = Math.max(1, Math.floor(ch.length / numPoints));
    
    for (let i = 0; i < numPoints; i++) {
      const start = i * step;
      const end = Math.min((i + 1) * step, ch.length);
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += Math.abs(ch[j] || 0);
        count++;
      }
      points.push(sum / (count || 1));
    }
    
    // Normalisieren
    const max = Math.max(...points, 1);
    const normalized = points.map(p => Math.max(-1, Math.min(1, p / max)));
    
    return {
      points: normalized,
      duration,
      sampleRate: sr,
    };
  } catch (e) {
    console.warn('Waveform-Berechnung fehlgeschlagen:', e);
    return null;
  }
}

/** Haupt-Analysefunktion: gibt - für eine url - BPM/Key/etc (offline). */
export async function analyzeMusic(url: string): Promise<TrackAnalysis | null> {
  // Prüfe Cache
  if (analysisCache[url]) return analysisCache[url];
  
  // Versuche vorhandene Analyse zu laden
  const cached = await loadAnalysisFromSupabase(url);
  if (cached) return cached;
  
  try {
    const buf = await fetchAudioBuffer(url);
    if (!buf) return null;
    const { ch, sr, duration } = toMonoMono(buf);
    const bpm = detectBpm(ch, sr);
    const { key, camelot } = detectKey(ch, sr);
    const { energy, danceability, loudness, flux } = energyAndDance(ch, sr);
    const analysis: TrackAnalysis = {
      bpm,
      key,
      camelot,
      energy,
      danceability,
      loudness,
      duration,
      flux,
    };
    analysisCache[url] = analysis;
    
    // Speichere in Supabase (falls implementiert)
    await saveAnalysisToSupabase(url, analysis);
    
    return analysis;
  } catch (err) {
    console.warn('Audio-Analyse fehlgeschlagen:', url, err);
    return null;
  }
}

/**
 * Throttled-Analyse: teilt große Audiodateien in Stücke auf und analysiert
 * sie nacheinander mit Pausen, um CPU-Auslastung während Playback nicht zu sprengen.
 */
export async function throttleAnalysis(
  url: string,
  chunkSizeSec = 30,
  pauseMs = 100,
  onProgress?: (done: number, total: number) => void
): Promise<TrackAnalysis | null> {
  // Erst einmal ganze Analyse für kleine Dateien
  try {
    const buf = await fetchAudioBuffer(url);
    if (!buf) return null;
    if (buf.duration <= chunkSizeSec) {
      // Klein genug für eine einzelne Analyse
      return analyzeMusic(url);
    }
    // Große Datei: teilen und nacheinander analysieren
    const { ch, sr } = toMonoMono(buf, buf.duration);
    const chunks = Math.ceil(buf.duration / chunkSizeSec);
    const bpmCandidates: number[] = [];
    const keyCandidates: { key: string; camelot: string }[] = [];

    for (let i = 0; i < chunks; i++) {
      const startSec = i * chunkSizeSec;
      const endSec = Math.min((i + 1) * chunkSizeSec, buf.duration);

      // Sample-Bereich berechnen
      const startSample = Math.floor(startSec * sr);
      const endSample = Math.floor(endSec * sr);
      const chunkLen = endSample - startSample;

      if (chunkLen <= 0) continue;

      const chunk = new Float32Array(chunkLen);
      for (let j = 0; j < chunkLen; j++) {
        chunk[j] = ch[startSample + j] || 0;
      }

      bpmCandidates.push(detectBpm(chunk, sr));
      keyCandidates.push(detectKey(chunk, sr));

      onProgress?.(i + 1, chunks);

      // Pause einlegen, außer es ist der letzte Chunk
      if (i < chunks - 1) {
        await new Promise(r => setTimeout(r, pauseMs));
      }
    }

    // Besten BPM und Key aus den Kandidaten wählen (Mehrheit oder Durchschnitt)
    const bpm = Math.round(bpmCandidates.reduce((a, b) => a + b, 0) / bpmCandidates.length);

    // Key mit höchster Übereinstimmung wählen
    let bestKey = keyCandidates[0];
    let bestScore = -1;
    for (const kc of keyCandidates) {
      const score = Math.abs(CAMELOT_MAJOR.indexOf(kc.camelot) - CAMELOT_MAJOR.indexOf(keyCandidates[0].camelot));
      if (score > bestScore) {
        bestScore = score;
        bestKey = kc;
      }
    }

    const energy = Math.min(1, bpm / 140); // Grobe Schätzung
    const analysis: TrackAnalysis = {
      bpm,
      key: bestKey.key,
      camelot: bestKey.camelot,
      energy,
      danceability: 0.5,
      loudness: -12,
      duration: buf.duration,
      flux: 0.5,
    };

    analysisCache[url] = analysis;
    await saveAnalysisToSupabase(url, analysis);
    return analysis;
  } catch (err) {
    console.warn('Throttled Audio-Analyse fehlgeschlagen:', url, err);
    return null;
  }
}

// Beim Start: Cache aus dem Storage laden.
try {
  const raw = storageGet('am_analysis');
  if (raw) analysisCache = { ...JSON.parse(raw) };
} catch { /* ignore */ }

// Global Type-Erweiterung für window.supabase (wird von der App bereitgestellt)
declare global {
  interface Window {
    supabase?: {
      from: (table: string) => {
        select: () => Promise<{ data: any[] | null; error: any }>;
        upsert: (data: any) => Promise<{ data: any; error: any }>;
      };
    };
  }
}