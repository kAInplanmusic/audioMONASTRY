/**
 * FIR-Filter einlesen (REW, Acourate, rePhase …): WAV oder Text mit einer Zahl je Zeile
 * ======================================================================================
 * Ablage im Studio-Speicher des Servers als Base64 (Float32, Kanäle hintereinander), am PA-Gerät
 * auf dessen Abtastrate umgerechnet. Rein, ohne Browser-API für Ton.
 */
import { parseWav } from '../instrument/sampleImport';
import { BackendMainResampler } from '../audio/backendMainResampler';

/** Obergrenze je Datei: passt als Eintrag in den Studio-Speicher (512 KB). */
export const FIR_MAX_SAMPLES = 90_000;
export interface FirData { rate: number; channels: Float32Array[] }

function parseText(text: string, rate: number): FirData {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  // REW-Export als Text: fünf Kopfzeilen, die Werte beginnen nach „* Data start“.
  const start = lines.findIndex((l) => /^\*\s*Data start/i.test(l));
  if (start >= 0) {
    const interval = lines.slice(0, start).map((l) => /^([\d.eE+-]+)\s*\/\/\s*Sample interval/i.exec(l)?.[1]).find(Boolean);
    if (interval && Number(interval) > 0) rate = Math.round(1 / Number(interval));
  }
  const rows = lines.slice(start + 1).filter((l) => l && !/^[#*;/]/.test(l)).map((l) => l.split(/[\s;,]+/).map(Number));
  if (!rows.length || rows.some((r) => !r.every(Number.isFinite))) throw new Error('Textdatei enthält nicht nur Zahlen');
  const stereo = rows.every((r) => r.length === 2);
  if (!stereo && rows.some((r) => r.length !== 1)) throw new Error('Bitte eine Zahl (mono) oder zwei Zahlen (links, rechts) je Zeile');
  return { rate, channels: (stereo ? [0, 1] : [0]).map((c) => Float32Array.from(rows, (r) => r[c])) };
}

function fromWav(bytes: Uint8Array): FirData {
  const { sampleRate, channels, samples } = parseWav(bytes), taps = samples.length / channels;
  return { rate: sampleRate, channels: Array.from({ length: Math.min(2, channels) }, (_c, c) => Float32Array.from({ length: taps }, (_v, i) => samples[i * channels + c])) };
}

/** `textRate`: Abtastrate für Textdateien ohne eigene Angabe. */
export function parseFir(name: string, bytes: Uint8Array, textRate = 48000): FirData {
  const isWav = bytes.length > 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF';
  const fir = isWav ? fromWav(bytes) : parseText(new TextDecoder().decode(bytes), textRate);
  const total = fir.channels.reduce((n, c) => n + c.length, 0);
  if (!total) throw new Error(`${name}: keine Koeffizienten gefunden`);
  if (total > FIR_MAX_SAMPLES) throw new Error(`${name}: zu lang (${total} Werte, höchstens ${FIR_MAX_SAMPLES})`);
  let peak = 0;
  for (const c of fir.channels) for (const v of c) { if (!Number.isFinite(v)) throw new Error(`${name}: ungültige Werte`); peak = Math.max(peak, Math.abs(v)); }
  if (peak === 0) throw new Error(`${name}: enthält nur Nullen`);
  return fir;
}

export function encodeFir(fir: FirData): string {
  const bytes = new Uint8Array(fir.channels.reduce((n, c) => n + c.length, 0) * 4), view = new DataView(bytes.buffer);
  let o = 0;
  for (const c of fir.channels) for (const v of c) { view.setFloat32(o, v, true); o += 4; }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return JSON.stringify({ rate: fir.rate, channels: fir.channels.length, data: btoa(bin) });
}

export function decodeFir(text: string): FirData {
  const raw = JSON.parse(text) as { rate?: unknown; channels?: unknown; data?: unknown };
  const bin = atob(String(raw.data ?? '')), channels = raw.channels === 2 ? 2 : 1, taps = bin.length / 4 / channels;
  if (!Number.isInteger(taps) || taps < 1 || typeof raw.rate !== 'number' || !(raw.rate >= 8000)) throw new Error('FIR-Eintrag beschädigt');
  const view = new DataView(Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer);
  return { rate: raw.rate, channels: Array.from({ length: channels }, (_c, c) => Float32Array.from({ length: taps }, (_v, i) => view.getFloat32((c * taps + i) * 4, true))) };
}

/** Impulsantwort auf eine andere Abtastrate bringen; der Frequenzgang bleibt gleich. */
export function resampleFir(fir: FirData, rate: number): Float32Array[] {
  if (fir.rate === rate) return fir.channels;
  const [l, r = l] = fir.channels, tail = 64, n = l.length + tail;
  const pad = (c: Float32Array) => { const out = new Float32Array(n); out.set(c); return out; };
  const scale = fir.rate / rate;
  return new BackendMainResampler(fir.rate, rate).process([pad(l), pad(r)], n).slice(0, fir.channels.length).map((c) => c.map((v) => v * scale));
}
