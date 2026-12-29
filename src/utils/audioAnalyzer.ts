/**
 * audioMONASTRY – lokale Audio-Analyse (kein API, kein extra Workflow).
 * ---------------------------------------------------------------
 * Analysiert ein Lied direkt im Browser via Web Audio API (Offline-Deckodierung):
 *   - BPM (Autokorrelation der Einsatz-Hüllkurve)
 *   - Key (Chromagramm + Krumhansl-Schmuckler-Template → Camelot)
 *   - Energy / Danceability / Loudness / Spectral Flux
 *
 * Ergebnis liegt je Sample im Studio-Speicher der Session (Server, G5);
 * im Fenster nur ein Arbeitsspeicher-Zwischenspeicher.
 */

import { fetchTitleData } from '../core/audio/titleSource';
import { createAnalysisAudioContext } from './audioContextFactory';
import { storageGetJson, storageSet } from './storage';
import { runToEnd, throttleAnalysis, waitUntilAnalysisAllowed } from './analysisThrottle';
import {
  buildBeatGrid, trackAnalysisStoreKey, validateTrackAnalysis,
  TRACK_ANALYSIS_MAX_CHARS, TRACK_ANALYSIS_PEAKS, TRACK_ANALYSIS_VERSION, type StoredTrackAnalysis,
} from '../../shared/trackAnalysis';

/** Frames pro Analyse-Stück, bevor die Event-Loop freigegeben wird. */
const FLUX_FRAMES_PER_CHUNK = 512;

export interface TrackAnalysis {
  bpm: number;
  /** 0..1; nahe 0 = kein Takt erkennbar, `bpm` ist dann nur ein Startwert. Nicht gespeichert. */
  bpmConfidence?: number;
  key: string;          // z.B. "Am"
  camelot: string;      // z.B. "8A"
  energy: number;       // 0..1
  danceability: number; // 0..1
  loudness: number;     // RMS-ähnlich in dB
  duration: number;     // Sekunden
  flux: number;         // Spectral Flux (0..~1)
  /** G5: Zeitstempel je Beat (s). */
  beats?: number[];
  /** G5: kompakte Wellenform 0..255. */
  peaks?: number[];
}

// Krumhansl-Schmuckler Major/Minor Key-Profile (12 Halbtöne, C als Basis).
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
// Camelot-Wheel pro Grundton (Index 0 = C) für Major/Minor. Moll war bis 2026-12-14
// um die Paralleltonart verschoben (Cm lieferte 8A statt 5A).
const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];

let analysisCache: Record<string, TrackAnalysis> = {};
/** Laufende Analysen je URL – verhindert Doppelrechnung im selben Fenster. */
const inflight = new Map<string, Promise<TrackAnalysis | null>>();

function toTrackAnalysis(s: StoredTrackAnalysis): TrackAnalysis {
  return {
    bpm: s.bpm, key: s.key, camelot: s.camelot, energy: s.energy, danceability: s.danceability,
    loudness: s.loudness, duration: s.duration, flux: s.flux, beats: s.beats, peaks: s.peaks,
  };
}

/**
 * G5: gespeicherte Analyse aus dem Studio-Speicher der Session lesen (Server-Wahrheit,
 * für alle Mitglieder gleich). Fehlt sie, ist sie ungültig oder veraltet → null.
 */
export function readStoredAnalysis(url: string): TrackAnalysis | null {
  const key = trackAnalysisStoreKey(url);
  const stored = validateTrackAnalysis(storageGetJson<unknown>(key), key);
  if (!stored || stored.version !== TRACK_ANALYSIS_VERSION || stored.url !== url) return null;
  return toTrackAnalysis(stored);
}

/** G5: Analyse geprüft in den Studio-Speicher schreiben (geht an den Server). */
export function writeStoredAnalysis(url: string, a: TrackAnalysis): boolean {
  const record: StoredTrackAnalysis = {
    version: TRACK_ANALYSIS_VERSION, url,
    bpm: a.bpm, beats: a.beats ?? [], key: a.key, camelot: a.camelot,
    energy: a.energy, danceability: a.danceability, loudness: a.loudness,
    duration: a.duration, flux: a.flux, peaks: a.peaks ?? [],
  };
  const key = trackAnalysisStoreKey(url);
  if (!validateTrackAnalysis(record, key)) return false;
  const json = JSON.stringify(record);
  if (json.length > TRACK_ANALYSIS_MAX_CHARS) return false;
  storageSet(key, json);
  return true;
}

/** Lädt und dekodiert eine Audio-Datei (offline, ohne Wiedergabe). */
async function fetchAudioBuffer(url: string): Promise<AudioBuffer | null> {
  const ab = await fetchTitleData(url);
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

/** Länge (s) einer Erzeugung, 0 bei leerer, stummer oder kaputter Datei; `null` = hier nicht prüfbar. */
export async function audibleSeconds(blob: Blob): Promise<number | null> {
  if (blob.size <= 44) return 0;
  const ctx = createAnalysisAudioContext();
  if (!ctx) return null;
  try {
    const buffer = await decode(ctx, await blob.arrayBuffer());
    for (let c = 0; c < buffer.numberOfChannels; c++) for (const v of buffer.getChannelData(c)) if (Math.abs(v) > 1e-3) return buffer.duration;
    return 0;
  } catch { return 0; }
  finally { void ctx.close?.(); }
}

function decode(ctx: AudioContext, ab: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    const fn = ctx.decodeAudioData.bind(ctx);
    fn(ab, resolve, reject);
  });
}

/** Samples je Stück bei Mono-Mischung und Wellenform (G6). */
const MONO_SAMPLES_PER_CHUNK = 65536;

interface ChannelSource { sampleRate: number; duration: number; numberOfChannels: number; getChannelData(c: number): Float32Array }

/** Reduziert auf mono (alle Kanäle gemittelt) – in Stücken für `throttleAnalysis()` (G6). */
export function* toMonoChunked(buffer: ChannelSource, maxSec = 180): Generator<void, { ch: Float32Array; sr: number; duration: number }, void> {
  const sr = buffer.sampleRate;
  const duration = buffer.duration;
  const len = Math.max(0, Math.floor(sr * Math.min(duration, maxSec)));
  const n = Math.max(1, Math.min(buffer.numberOfChannels, 8));
  const channels: Float32Array[] = [];
  for (let c = 0; c < Math.min(buffer.numberOfChannels, 8); c++) channels.push(buffer.getChannelData(c));
  const ch = new Float32Array(len);
  for (let start = 0; start < len; start += MONO_SAMPLES_PER_CHUNK) {
    const end = Math.min(len, start + MONO_SAMPLES_PER_CHUNK);
    for (let i = start; i < end; i++) {
      let s = 0;
      for (let c = 0; c < channels.length; c++) s += channels[c][i] || 0;
      ch[i] = s / n;
    }
    if (end < len) yield;
  }
  return { ch, sr, duration };
}

/** Kompakte Wellenform: Spitzenwerte (0..255) über das ganze Mono-Signal, in Stücken. */
export function* computePeaks(ch: Float32Array, count = TRACK_ANALYSIS_PEAKS): Generator<void, number[], void> {
  const out: number[] = [];
  if (ch.length === 0) return out;
  const bins = Math.min(count, ch.length);
  let since = 0;
  for (let b = 0; b < bins; b++) {
    const from = Math.floor((b * ch.length) / bins);
    const to = Math.floor(((b + 1) * ch.length) / bins);
    let m = 0;
    for (let i = from; i < to; i++) { const v = Math.abs(ch[i]); if (v > m) m = v; }
    out.push(Math.max(0, Math.min(255, Math.round(m * 255))));
    since += to - from;
    if (since >= MONO_SAMPLES_PER_CHUNK) { since = 0; yield; }
  }
  return out;
}

/** Erster Beat: Phase, an der die Onset-Hüllkurve im BPM-Raster am stärksten ist. */
function* detectFirstBeat(ch: Float32Array, sr: number, bpm: number): Generator<void, number, void> {
  const flux = yield* computeFlux(ch, sr);
  const hop = Math.floor(sr / 43);
  if (flux.length < 2 || hop <= 0 || !(bpm > 0)) return 0;
  const fps = sr / hop;
  const period = (60 / bpm) * fps;
  let best = 0, bestScore = -1;
  for (let off = 0; off < Math.ceil(period); off++) {
    let score = 0;
    for (let t = off; t < flux.length; t += period) score += flux[Math.round(t)] ?? 0;
    if (score > bestScore) { bestScore = score; best = off; }
    if (off % 16 === 15) yield;
  }
  return best / fps;
}

/** Spectral-Flux an allen Windows via FFT (vereinfacht: Frame-Energie-Differenz). */
function* computeFlux(ch: Float32Array, sr: number): Generator<void, Float32Array, void> {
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
    if (flux.length % FLUX_FRAMES_PER_CHUNK === 0) yield;
  }
  return new Float32Array(flux);
}

const NO_TEMPO = { bpm: 128, confidence: 0 };

/**
 * BPM über die Autokorrelation der Einsatz-Hüllkurve.
 *
 * Je Kandidat (60–200 BPM) zählt die mittlere Ähnlichkeit nach 1–4 Schlägen: Das doppelte Tempo verliert,
 * weil jeder zweite Schlag fehlt; das halbe Tempo passt rechnerisch genauso gut und verliert nur über eine
 * sanfte Gewichtung um 125 BPM. Vorher zählte ein Histogramm aller Abstände, das ab 120 BPM fast immer das
 * halbe Tempo oder zwei Drittel lieferte. `confidence` 0..1 ist die Ähnlichkeit am Gewinner.
 */
function* detectTempo(ch: Float32Array, sr: number): Generator<void, { bpm: number; confidence: number }, void> {
  const flux = yield* computeFlux(ch, sr);
  const fps = sr / Math.floor(sr / 43);
  if (flux.length < fps * 2) return NO_TEMPO;
  // Leichte Glättung: Schläge liegen selten genau auf dem Fensterraster.
  const env = new Float32Array(flux.length);
  let mean = 0;
  for (let i = 0; i < flux.length; i++) {
    env[i] = 0.25 * (flux[i - 1] ?? 0) + 0.5 * flux[i] + 0.25 * (flux[i + 1] ?? 0);
    mean += env[i] / flux.length;
  }
  let power = 0;
  for (let i = 0; i < env.length; i++) { env[i] -= mean; power += env[i] * env[i]; }
  if (power / env.length < 1e-10) return NO_TEMPO;

  const maxLag = Math.min(Math.floor(env.length / 2), Math.ceil(fps * 16));
  const ac = new Float32Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = lag; i < env.length; i++) sum += env[i] * env[i - lag];
    ac[lag] = (sum / (env.length - lag)) / (power / env.length);
    if (lag % 32 === 31) yield;
  }
  const at = (lag: number): number => {
    const i = Math.floor(lag);
    return i + 1 > maxLag ? 0 : ac[i] + (ac[i + 1] - ac[i]) * (lag - i);
  };
  const support = (bpm: number, from: number, to: number): number => {
    const period = (60 / bpm) * fps;
    let sum = 0, n = 0;
    for (let k = from; k <= to && k * period < maxLag; k++) { sum += at(k * period); n++; }
    return n ? sum / n : 0;
  };
  let best = 0, bestScore = 0;
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    const octaves = Math.log2(bpm / 125);
    const score = support(bpm, 1, 4) * Math.exp(-0.5 * (octaves / 0.9) ** 2);
    if (score > bestScore) { bestScore = score; best = bpm; }
  }
  if (!best) return NO_TEMPO;
  // Feinabgleich über viele Schläge: ein Fensterschritt verteilt sich auf bis zu 16 Perioden.
  let fine = best, fineScore = -Infinity;
  for (let bpm = best * 0.985; bpm <= best * 1.015; bpm += 0.05) {
    const score = support(bpm, 4, 16);
    if (score > fineScore) { fineScore = score; fine = bpm; }
  }
  const whole = Math.round(fine);
  return { bpm: Math.abs(fine - whole) <= 0.15 ? whole : Math.round(fine * 10) / 10, confidence: Math.max(0, Math.min(1, support(best, 1, 4))) };
}

/** Key/Camelot via Chromagramm + Krumhansl-Schmuckler-Korrelation. */
function* detectKey(ch: Float32Array, sr: number): Generator<void, { key: string; camelot: string }, void> {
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
      yield;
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
function* energyAndDance(ch: Float32Array, sr: number): Generator<void, { energy: number; danceability: number; loudness: number; flux: number }, void> {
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
  const fluxArr = yield* computeFlux(ch, sr);
  let fluxSum = 0;
  for (let i = 0; i < fluxArr.length; i++) fluxSum += fluxArr[i];
  const flux = fluxArr.length ? fluxSum / fluxArr.length : 0;
  const danceability = Math.max(0, Math.min(1, Math.min(1, flux * 40)));

  return { energy, danceability, loudness, flux };
}

/**
 * Analyse eines Mono-Signals als Generator (G6): jedes `yield` ist eine
 * Stückgrenze für `throttleAnalysis()`. `analyzeSamplesSync` ist der
 * ungedrosselte Referenzlauf mit identischem Ergebnis.
 */
export function* analyzeSamples(ch: Float32Array, sr: number, duration: number): Generator<void, TrackAnalysis, void> {
  const { bpm, confidence: bpmConfidence } = yield* detectTempo(ch, sr);
  const { key, camelot } = yield* detectKey(ch, sr);
  const { energy, danceability, loudness, flux } = yield* energyAndDance(ch, sr);
  const firstBeat = yield* detectFirstBeat(ch, sr, bpm);
  const beats = buildBeatGrid(bpm, firstBeat, duration);
  const peaks = yield* computePeaks(ch);
  return { bpm, bpmConfidence, key, camelot, energy, danceability, loudness, duration, flux, beats, peaks };
}

export function analyzeSamplesSync(ch: Float32Array, sr: number, duration: number): TrackAnalysis {
  return runToEnd(analyzeSamples(ch, sr, duration));
}

/**
 * Haupt-Analysefunktion: BPM/Beatgrid/Key/Wellenform für eine URL.
 * G5: zuerst der gespeicherte Eintrag der Session (alle Nutzer sehen dieselben
 * Werte); gerechnet wird nur, wenn er fehlt oder die Version veraltet ist.
 * G6: Warten vor dem Dekodieren, Mono-Mischung und Analyse in Stücken mit
 * Pause bei Wiedergabe/Aufnahme.
 */
export async function analyzeMusic(url: string, decoded?: AudioBuffer | null): Promise<TrackAnalysis | null> {
  const stored = readStoredAnalysis(url);
  if (stored) { analysisCache[url] = stored; return stored; }
  if (analysisCache[url]) return analysisCache[url];
  const running = inflight.get(url);
  if (running) return running;
  const job = (async () => {
    try {
      await waitUntilAnalysisAllowed();
      const buf = decoded ?? await fetchAudioBuffer(url);
      if (!buf) return null;
      const analysis = await throttleAnalysis((function* () {
        const { ch, sr, duration } = yield* toMonoChunked(buf);
        return yield* analyzeSamples(ch, sr, duration);
      })());
      // Ein anderes Mitglied war schneller: dessen Eintrag gilt für alle.
      const again = readStoredAnalysis(url);
      if (again) { analysisCache[url] = again; return again; }
      analysisCache[url] = analysis;
      writeStoredAnalysis(url, analysis);
      return analysis;
    } catch (err) {
      console.warn('Audio-Analyse fehlgeschlagen:', url, err);
      return null;
    } finally {
      inflight.delete(url);
    }
  })();
  inflight.set(url, job);
  return job;
}

/** Nur für Tests. */
export function resetAnalysisCacheForTests(): void {
  analysisCache = {};
  inflight.clear();
}
