/**
 * Rechenwege der KI-Simulation auf dem Server: Sprachverständnis und echte Audio-Messung auf der CPU.
 * Beides ersetzt frühere Festwerte (120 BPM, C, „instrumental“). Kein Netz, kein Vast.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { CommandUnderstanding } from '../src/core/ai/simulation/commandUnderstanding';
import { SemanticLexicon } from '../src/core/ai/simulation/semanticLexicon';
import { registerSimulationEngine, type MeasuredAudio, type SimulationEngine } from '../src/core/ai/simulation/simulationEngine';
import { analyzeSamples } from '../src/utils/audioAnalyzer';

const SAMPLE_RATE = 44_100;
const MAX_SECONDS = 180;
/** Gleicher Deckel wie auf dem GPU-Pod (`_audio_bytes`). */
const MAX_BYTES = 25 * 1024 * 1024;
const DECODE_TIMEOUT_MS = 60_000;

function decode(audio: Buffer, signal?: AbortSignal): Promise<{ samples: Float32Array; report: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-hide_banner', '-nostdin', '-protocol_whitelist', 'pipe', '-threads', '1', '-i', 'pipe:0', '-vn', '-t', String(MAX_SECONDS),
      '-af', 'ebur128=peak=sample:framelog=quiet', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'], timeout: DECODE_TIMEOUT_MS, ...(signal ? { signal } : {}) });
    // Der Mixer auf demselben Rechner hat Vorrang.
    try { if (child.pid) setPriority(child.pid, 15); } catch { /* nicht überall erlaubt */ }
    const out: Buffer[] = [];
    let report = '';
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { report = (report + chunk.toString()).slice(-8000); });
    child.stdin.on('error', () => { /* ffmpeg hat früher beendet; der Exit-Code entscheidet */ });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) { reject(new Error('Audio nicht lesbar (Format unbekannt oder Datei beschädigt)')); return; }
      const bytes = Buffer.concat(out);
      resolve({ samples: new Float32Array(new Uint8Array(bytes).buffer, 0, Math.floor(bytes.length / 4)), report });
    });
    child.stdin.end(audio);
  });
}

/** Energieanteile Bass/Mitten/Höhen über zwei einfache Filter; gibt regelmäßig den Haupt-Thread frei. */
async function bandShares(x: Float32Array): Promise<MeasuredAudio['bands'] & { power: number; peak: number }> {
  const a = 1 - Math.exp((-2 * Math.PI * 150) / SAMPLE_RATE), b = 1 - Math.exp((-2 * Math.PI * 4000) / SAMPLE_RATE);
  let lp1 = 0, lp2 = 0, low = 0, mid = 0, high = 0, power = 0, peak = 0;
  for (let i = 0; i < x.length; i++) {
    const s = x[i];
    lp1 += a * (s - lp1); lp2 += b * (s - lp2);
    low += lp1 * lp1; mid += (lp2 - lp1) ** 2; high += (s - lp2) ** 2; power += s * s;
    if (Math.abs(s) > peak) peak = Math.abs(s);
    if ((i & 0x3ffff) === 0x3ffff) await nextTurn();
  }
  const total = low + mid + high || 1;
  return { low: low / total, mid: mid / total, high: high / total, power, peak };
}

export async function measureAudio(audioBase64: string, signal?: AbortSignal): Promise<MeasuredAudio> {
  const audio = Buffer.from(audioBase64.replace(/^data:[^,]*,/, ''), 'base64');
  if (audio.length < 44) throw new Error('Audio fehlt oder ist zu kurz');
  if (audio.length > MAX_BYTES) throw new Error('Audio zu groß (höchstens 25 MB)');
  const { samples, report } = await decode(audio, signal);
  if (samples.length < SAMPLE_RATE) throw new Error('Für eine Messung wird mindestens 1 Sekunde Audio gebraucht');
  const duration = samples.length / SAMPLE_RATE;
  const bands = await bandShares(samples);
  if (bands.peak < 1e-5) throw new Error('Die Aufnahme ist still, es gibt nichts zu messen');
  const run = analyzeSamples(samples, SAMPLE_RATE, duration);
  let step = run.next();
  while (!step.done) { signal?.throwIfAborted(); await nextTurn(); step = run.next(); }
  const music = step.value;
  const lufs = Number(/\bI:\s*(-?\d+(?:\.\d+)?) LUFS/.exec(report.slice(report.lastIndexOf('Summary')))?.[1] ?? NaN);
  const peak = Number(/Peak:\s*(-?\d+(?:\.\d+)?) dBFS/.exec(report)?.[1] ?? NaN);
  const total = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(report);
  return {
    bpm: (music.bpmConfidence ?? 0) >= 0.15 ? music.bpm : null, key: music.key, camelot: music.camelot,
    loudnessLufs: Number.isFinite(lufs) && lufs > -70 ? lufs : null,
    peakDbfs: Number.isFinite(peak) ? peak : 20 * Math.log10(bands.peak),
    rms: Math.sqrt(bands.power / samples.length),
    durationSeconds: total ? Number(total[1]) * 3600 + Number(total[2]) * 60 + Number(total[3]) : duration < MAX_SECONDS - 0.1 ? duration : null,
    bands: { low: bands.low, mid: bands.mid, high: bands.high },
    transientStrength: music.danceability,
    analyzedSeconds: duration,
  };
}

/** Lädt das Lexikon erst beim ersten Satz (rund 80 ms) und misst höchstens eine Datei gleichzeitig. */
export function createSimulationEngine(file = path.join(process.cwd(), 'services', 'semantic-lexicon', 'lexicon.bin')): SimulationEngine {
  let understanding: CommandUnderstanding | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    understand(task) {
      understanding ??= new CommandUnderstanding(new SemanticLexicon(readFileSync(file)));
      return understanding.understand(task);
    },
    measure(audio, signal) {
      const next = queue.then(() => measureAudio(audio, signal));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

export function startAiSimulation(): void { registerSimulationEngine(createSimulationEngine()); }
