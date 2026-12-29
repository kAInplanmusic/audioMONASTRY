/**
 * spatialMONK · Einmessen (TODO 5.5), reine Rechnung ohne Browser.
 *
 * Je Lautsprecher ein logarithmischer Sweep (Farina), Entfaltung im Frequenzbereich
 * zur Impulsantwort, daraus Laufzeit, Polarität, Pegel und grobe Bänder. Ein Wert
 * zählt nur mit mindestens drei gültigen, übereinstimmenden Wiederholungen.
 *
 * Grenzen: Laufzeiten sind relativ zum Bezugslautsprecher (die Gerätelatenz ist
 * unbekannt). Pegel sind relativ; absolute Schalldruckwerte gibt es nicht. Korrigiert
 * wird nur nach unten im Pegel, dazu Laufzeit und Polarität; kein EQ.
 */
import { fftInPlace } from '../../dsp/oversampling';
import { CORRECTION_MAX_DELAY_MS, CORRECTION_MIN_TRIM_DB, type SpatialCalibration, type SpeakerCorrection } from './deviceProfile';

export const MIN_VALID_REPEATS = 3;
export const MAX_ATTEMPTS = 6;
export const MAX_POSITIONS = 5;
export const SWEEP_LEVELS_DBFS = [-40, -30, -24, -18] as const;
/** Stille vor dem Sweep (Grundrauschen) und Nachlauf (Latenz + Raum). */
export const PRE_S = 0.25;
export const TAIL_S = 0.7;
const SWEEP_S = 1.5;
const MIN_SNR_DB = 15;
const CLIP = 0.985;
const MAX_DELAY_SPREAD_MS = 0.2;
const MAX_LEVEL_SPREAD_DB = 1;
/** Bezug am Anfang und Ende einer Position; mehr Abweichung heißt Aussetzer oder fremder Takt. */
const MAX_REFERENCE_DRIFT_MS = 2;
/** Laufzeit gegen Raumplan: mehr Abweichung deutet auf vertauschte Lautsprecher. */
const MAX_GEOMETRY_ERROR_MS = 2.5;
const SOUND_MPS = 343;
const MIN_POLARITY_CONFIDENCE = 1.3;

export type MeasureRole = 'satellite' | 'subwoofer';
const SWEEP_RANGE: Record<MeasureRole, [number, number]> = { satellite: [80, 18000], subwoofer: [20, 200] };
/** Pegel aus diesem Bereich: dort strahlen Lautsprecher und Mikrofon verlässlich. */
const LEVEL_RANGE: Record<MeasureRole, [number, number]> = { satellite: [300, 5000], subwoofer: [35, 90] };
export const COARSE_BANDS: readonly [string, number, number][] = [['Tief', 100, 400], ['Mitte', 400, 2500], ['Hoch', 2500, 10000]];
export const OCTAVE_BANDS: readonly [string, number, number][] = [125, 250, 500, 1000, 2000, 4000, 8000, 16000]
  .map((f) => [f >= 1000 ? `${f / 1000}k` : String(f), f / Math.SQRT2, Math.min(18000, f * Math.SQRT2)]);

export interface MicCalibration { hz: number[]; db: number[] }

/** Mikrofon-Kalibrierdatei (TXT/FRD): je Zeile „Frequenz dB [Phase]“, Kommentare mit * # ; oder ". */
export function parseMicCalibration(text: string): { ok: true; calibration: MicCalibration } | { ok: false; reason: string } {
  const points: [number, number][] = [];
  for (const raw of text.slice(0, 1_000_000).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[*#;"]/.test(line)) continue;
    // Deutsches Dezimalkomma nur, wenn das Komma nicht die Spalten trennt.
    const cells = (/[\t ;]/.test(line) ? line.replace(/(\d),(\d)/g, '$1.$2').replace(/,/g, ' ') : line).split(/[\s,;]+/).filter(Boolean).map(Number);
    if (cells.length < 2 || !Number.isFinite(cells[0]) || !Number.isFinite(cells[1])) {
      if (points.length) return { ok: false, reason: `Zeile nicht lesbar: ${line.slice(0, 40)}` };
      continue; // Kopfzeile
    }
    points.push([cells[0], cells[1]]);
  }
  if (points.length < 5) return { ok: false, reason: 'Zu wenige Messpunkte in der Datei.' };
  if (points.some(([f], i) => f <= 0 || f > 200000 || (i > 0 && f <= points[i - 1][0]))) return { ok: false, reason: 'Frequenzen müssen aufsteigend sein.' };
  if (points.some(([, d]) => Math.abs(d) > 40)) return { ok: false, reason: 'Werte über ±40 dB: das ist keine Kalibrierkurve.' };
  return { ok: true, calibration: { hz: points.map((p) => p[0]), db: points.map((p) => p[1]) } };
}
function micDb(cal: MicCalibration | null, hz: number): number {
  if (!cal) return 0;
  const n = cal.hz.length;
  if (hz <= cal.hz[0]) return cal.db[0];
  if (hz >= cal.hz[n - 1]) return cal.db[n - 1];
  let i = 1;
  while (cal.hz[i] < hz) i++;
  const t = Math.log(hz / cal.hz[i - 1]) / Math.log(cal.hz[i] / cal.hz[i - 1]);
  return cal.db[i - 1] + t * (cal.db[i] - cal.db[i - 1]);
}

/** Logarithmischer Sweep, weich ein- und ausgeblendet; Spitze höchstens −18 dBFS. */
export function logSweep(role: MeasureRole, sampleRate: number, peakDbfs: number): Float32Array {
  if (!(SWEEP_LEVELS_DBFS as readonly number[]).includes(peakDbfs)) throw new RangeError('Unsafe sweep level');
  const [f0, f1] = SWEEP_RANGE[role], n = Math.round(SWEEP_S * sampleRate), k = Math.log(f1 / f0), peak = 10 ** (peakDbfs / 20);
  const fadeIn = Math.round(0.05 * sampleRate), fadeOut = Math.round(0.01 * sampleRate);
  return Float32Array.from({ length: n }, (_, i) => peak * Math.sin(2 * Math.PI * f0 * SWEEP_S / k * (Math.exp(i / n * k) - 1))
    * Math.min(1, 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, i / fadeIn)), 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, (n - 1 - i) / fadeOut))));
}

export interface SweepReading {
  /** Ankunft gegenüber dem Abspielzeitpunkt, inklusive unbekannter Gerätelatenz. */
  arrivalMs: number;
  levelDb: number;
  snrDb: number;
  polarity: 1 | -1;
  /** Verhältnis der stärksten Spitze zur Gegenspitze; nahe 1 = Polarität nicht sicher. */
  polarityConfidence: number;
  bandsDb: number[];
  problem: 'clipping' | 'noise' | 'invalid' | null;
}

/**
 * Eine Aufnahme auswerten. `stimulusAt` = Index in der Aufnahme, an dem der Sweep
 * das Gerät verlassen sollte; davor liegt nur Raumgeräusch.
 */
export function analyseSweep(recording: Float32Array, stimulusAt: number, sweep: Float32Array, role: MeasureRole, sampleRate: number,
  bands: readonly [string, number, number][] = COARSE_BANDS, mic: MicCalibration | null = null): SweepReading {
  const bad = (problem: SweepReading['problem'], snrDb = 0): SweepReading =>
    ({ arrivalMs: 0, levelDb: -Infinity, snrDb, polarity: 1, polarityConfidence: 1, bandsDb: bands.map(() => -Infinity), problem });
  let clipped = 0, noise = 0, signal = 0;
  for (let i = 0; i < recording.length; i++) {
    const v = recording[i];
    if (!Number.isFinite(v)) return bad('invalid');
    if (Math.abs(v) >= CLIP) clipped++;
  }
  if (clipped > 2) return bad('clipping');
  const tail = recording.length - stimulusAt - sweep.length;
  if (stimulusAt < 64 || tail < 64) return bad('invalid');
  // Gleichanteil des Mikrofons zählt nicht als Rauschen.
  let dc = 0;
  for (let i = 0; i < stimulusAt; i++) dc += recording[i] / stimulusAt;
  for (let i = 0; i < stimulusAt; i++) noise += (recording[i] - dc) ** 2 / stimulusAt;
  for (let i = stimulusAt; i < recording.length; i++) signal += (recording[i] - dc) ** 2 / sweep.length;
  const snrDb = 10 * Math.log10((signal + 1e-20) / (noise + 1e-20));
  if (snrDb < MIN_SNR_DB) return bad('noise', snrDb);

  let size = 1;
  while (size < recording.length - stimulusAt + sweep.length) size <<= 1;
  const yr = new Float64Array(size), yi = new Float64Array(size), xr = new Float64Array(size), xi = new Float64Array(size);
  for (let i = stimulusAt; i < recording.length; i++) yr[i - stimulusAt] = recording[i] - dc;
  xr.set(sweep);
  fftInPlace(yr, yi, false); fftInPlace(xr, xi, false);
  let maxPower = 0;
  for (let k = 0; k <= size / 2; k++) maxPower = Math.max(maxPower, xr[k] ** 2 + xi[k] ** 2);
  const eps = maxPower * 1e-4, [f0, f1] = SWEEP_RANGE[role];
  // H = Y·X*/(|X|²+ε), nur im Sweep-Bereich; außerhalb stünde bloß verstärktes Rauschen.
  for (let k = 0; k < size; k++) {
    const hz = Math.min(k, size - k) * sampleRate / size, d = xr[k] ** 2 + xi[k] ** 2 + eps;
    const w = hz < f0 || hz > f1 ? 0 : 1 / d;
    const re = (yr[k] * xr[k] + yi[k] * xi[k]) * w, im = (yi[k] * xr[k] - yr[k] * xi[k]) * w;
    yr[k] = re; yi[k] = im;
  }
  const band = (lo: number, hi: number): number => {
    let sum = 0, weight = 0;
    // Gleich breite Oktavanteile: 1/f-Gewicht.
    for (let k = Math.max(1, Math.ceil(lo * size / sampleRate)); k <= Math.min(size / 2, Math.floor(hi * size / sampleRate)); k++) {
      sum += (yr[k] ** 2 + yi[k] ** 2) * 10 ** (-micDb(mic, k * sampleRate / size) / 10) / k; weight += 1 / k;
    }
    return 10 * Math.log10((weight ? sum / weight : 0) + 1e-20);
  };
  const levelDb = band(...LEVEL_RANGE[role]), bandsDb = bands.map(([, lo, hi]) => band(lo, hi));
  fftInPlace(yr, yi, true);
  let max = 0;
  for (let i = 0; i < tail; i++) max = Math.max(max, Math.abs(yr[i]));
  if (!(max > 0)) return bad('noise', snrDb);
  // Direktschall: erste Spitze mit mindestens halber Höhe (Reflexionen kommen später, auch lautere).
  let at = 0;
  while (at < tail && Math.abs(yr[at]) < max * 0.5) at++;
  const reach = Math.max(2, Math.round(sampleRate / (role === 'satellite' ? 4000 : 120)));
  for (let i = at, end = Math.min(tail - 1, at + reach); i <= end; i++) if (Math.abs(yr[i]) > Math.abs(yr[at])) at = i;
  let counter = 0;
  for (let i = Math.max(0, at - reach); i <= Math.min(tail - 1, at + reach); i++) if (yr[i] * yr[at] < 0) counter = Math.max(counter, Math.abs(yr[i]));
  const a = Math.abs(yr[Math.max(0, at - 1)]), b = Math.abs(yr[at]), c = Math.abs(yr[at + 1]);
  const shift = a + c - 2 * b < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / (a - 2 * b + c))) : 0;
  return { arrivalMs: (at + shift) / sampleRate * 1000, levelDb, snrDb, polarity: yr[at] < 0 ? -1 : 1,
    polarityConfidence: Math.min(99, b / Math.max(counter, b / 99)), bandsDb, problem: null };
}

const median = (v: readonly number[]): number => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export interface MeasureChannel {
  /** Kanal im Ausgangsblock (SAT01 = 0 …). */
  index: number; id: string; speaker: string; role: MeasureRole;
  /** Abstand zum Hörplatz laut Raumplan. */
  distanceM: number;
}
/** Spielt den Sweep auf genau einem Kanal und liefert die Aufnahme auf derselben Uhr. */
export interface MeasureRig {
  readonly sampleRate: number;
  measure(channel: number, stimulus: Float32Array, signal: AbortSignal): Promise<{ recording: Float32Array; stimulusAt: number }>;
}
export interface MeasureProgress { position: number; positions: number; channel: number; channels: number; repeat: number }
export interface MeasuredSpeaker {
  id: string; speaker: string; role: MeasureRole; valid: boolean;
  /** Warum ungültig oder auffällig (Klartext für die Bedienenden). */
  notes: string[];
  /** Relativ zum Bezugslautsprecher (erster Satellit), Hörplatz. */
  delayMs: number | null;
  /** Relativ zum Median aller Satelliten, über alle Positionen gemittelt. */
  levelDb: number | null;
  polarity: 1 | -1 | null;
  snrDb: number | null;
  bandsDb: number[];
}
export interface MeasurementResult {
  calibrated: boolean; positions: number; bandNames: string[]; speakers: MeasuredSpeaker[];
  /** Vorschlag; wirkt erst nach ausdrücklicher Übernahme. Leer = nichts Verlässliches gemessen. */
  proposal: SpatialCalibration | null;
}

const PROBLEM_TEXT = { clipping: 'Aufnahme übersteuert', noise: 'zu leise oder kein Signal', invalid: 'Aufnahme unbrauchbar' } as const;
type Combined = { arrivalMs: number; levelDb: number; snrDb: number; polarity: 1 | -1 | null; bandsDb: number[] } | { problem: string };

/** So lange wiederholen, bis drei Messungen übereinstimmen; sonst Grund nennen. */
async function measureChannel(rig: MeasureRig, channel: MeasureChannel, sweep: Float32Array, bands: readonly [string, number, number][],
  mic: MicCalibration | null, signal: AbortSignal, onRepeat: (n: number) => void): Promise<Combined> {
  const good: SweepReading[] = [];
  let last = 'Wiederholungen streuen zu stark';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    onRepeat(attempt);
    const { recording, stimulusAt } = await rig.measure(channel.index, sweep, signal);
    signal.throwIfAborted();
    const r = analyseSweep(recording, stimulusAt, sweep, channel.role, rig.sampleRate, bands, mic);
    if (r.problem) {
      last = PROBLEM_TEXT[r.problem];
      // Übersteuern wird durch Wiederholen nicht besser.
      if (r.problem === 'clipping' || (r.problem === 'noise' && attempt >= MIN_VALID_REPEATS && !good.length)) break;
      continue;
    }
    good.push(r);
    if (good.length < MIN_VALID_REPEATS) continue;
    const at = median(good.map((g) => g.arrivalMs)), level = median(good.map((g) => g.levelDb));
    const spread = channel.role === 'subwoofer' ? MAX_DELAY_SPREAD_MS * 5 : MAX_DELAY_SPREAD_MS;
    const agree = good.filter((g) => Math.abs(g.arrivalMs - at) <= spread && Math.abs(g.levelDb - level) <= MAX_LEVEL_SPREAD_DB);
    if (agree.length < MIN_VALID_REPEATS) { last = 'Wiederholungen streuen zu stark'; continue; }
    const signs = agree.filter((g) => g.polarityConfidence >= MIN_POLARITY_CONFIDENCE).map((g) => g.polarity);
    return { arrivalMs: median(agree.map((g) => g.arrivalMs)), levelDb: median(agree.map((g) => g.levelDb)), snrDb: Math.min(...agree.map((g) => g.snrDb)),
      polarity: signs.length >= MIN_VALID_REPEATS && signs.every((s) => s === signs[0]) ? signs[0] : null,
      bandsDb: bands.map((_, b) => median(agree.map((g) => g.bandsDb[b]))) };
  }
  return { problem: last };
}

/**
 * Ganzer Ablauf: je Mikrofonposition Bezug → alle Kanäle → Bezug. Position 1 ist der
 * Hörplatz (Laufzeit, Polarität); weitere Positionen mitteln nur den Pegel.
 */
export async function runRoomMeasurement({ rig, channels, positions, peakDbfs, mic = null, signal, onProgress, nextPosition }: {
  rig: MeasureRig; channels: readonly MeasureChannel[]; positions: number; peakDbfs: number; mic?: MicCalibration | null; signal: AbortSignal;
  onProgress?: (p: MeasureProgress) => void;
  /** Wartet, bis das Mikrofon an der Position steht (1-basiert). */
  nextPosition: (position: number) => Promise<void>;
}): Promise<MeasurementResult> {
  const reference = channels.find((c) => c.role === 'satellite');
  if (!reference || !(positions >= 1 && positions <= MAX_POSITIONS)) throw new RangeError('Invalid measurement plan');
  const bands = mic ? OCTAVE_BANDS : COARSE_BANDS;
  const sweeps = { satellite: logSweep('satellite', rig.sampleRate, peakDbfs), subwoofer: logSweep('subwoofer', rig.sampleRate, peakDbfs) };
  const readings: Combined[][] = channels.map(() => []);
  const delays: (number | null)[] = channels.map(() => null);
  for (let p = 1; p <= positions; p++) {
    await nextPosition(p);
    signal.throwIfAborted();
    const run = (c: MeasureChannel, i: number) => measureChannel(rig, c, sweeps[c.role], bands, mic, signal,
      (repeat) => onProgress?.({ position: p, positions, channel: i + 1, channels: channels.length, repeat }));
    const first = await run(reference, channels.indexOf(reference));
    if ('problem' in first) throw new Error(`Bezugslautsprecher ${reference.speaker}: ${first.problem}.`);
    for (const [i, c] of channels.entries()) readings[i].push(c === reference ? first : await run(c, i));
    const last = await run(reference, channels.indexOf(reference));
    if ('problem' in last) throw new Error(`Bezugslautsprecher ${reference.speaker} am Ende: ${last.problem}.`);
    const drift = last.arrivalMs - first.arrivalMs;
    if (Math.abs(drift) > MAX_REFERENCE_DRIFT_MS) throw new Error(`Zeitbezug verloren (${drift.toFixed(1)} ms). Bitte neu messen.`);
    if (p === 1) channels.forEach((_, i) => {
      const r = readings[i][0];
      if (!('problem' in r)) delays[i] = channels[i] === reference ? 0 : r.arrivalMs - first.arrivalMs - drift * (i + 1) / (channels.length + 1);
    });
  }
  return summarize(channels, readings, delays, positions, bands, mic !== null, reference);
}

function summarize(channels: readonly MeasureChannel[], readings: Combined[][], delays: (number | null)[], positions: number,
  bands: readonly [string, number, number][], calibrated: boolean, reference: MeasureChannel): MeasurementResult {
  const ok = (i: number) => readings[i].filter((r): r is Exclude<Combined, { problem: string }> => !('problem' in r));
  const levels = channels.map((_, i) => { const g = ok(i); return g.length === positions ? 10 * Math.log10(g.reduce((s, r) => s + 10 ** (r.levelDb / 10), 0) / g.length) : null; });
  const satLevels = levels.filter((l, i): l is number => l !== null && channels[i].role === 'satellite');
  const base = satLevels.length ? median(satLevels) : 0;
  const signs = channels.map((c, i) => { const r = readings[i][0]; return c.role === 'satellite' && r && !('problem' in r) ? r.polarity : null; });
  const known = signs.filter((s): s is 1 | -1 => s !== null);
  // Mikrofone und Vorstufen können selbst drehen: es zählt nur die Abweichung von der Mehrheit.
  const majority = known.filter((s) => s === 1).length * 2 >= known.length ? 1 : -1;
  const speakers = channels.map((c, i): MeasuredSpeaker => {
    const g = ok(i), notes = readings[i].flatMap((r, p) => ('problem' in r ? [`Position ${p + 1}: ${r.problem}`] : []));
    const valid = levels[i] !== null;
    if (valid && c.role === 'satellite' && delays[i] !== null) {
      const expected = (c.distanceM - reference.distanceM) / SOUND_MPS * 1000;
      if (Math.abs(delays[i]! - expected) > MAX_GEOMETRY_ERROR_MS)
        notes.push(`Laufzeit passt nicht zum Raumplan (${(delays[i]! - expected).toFixed(1)} ms): falscher Lautsprecher oder Position?`);
    }
    const sign = signs[i];
    if (valid && c.role === 'satellite' && sign === null) notes.push('Polarität nicht sicher');
    if (sign !== null && sign !== majority) notes.push('verpolt');
    return { id: c.id, speaker: c.speaker, role: c.role, valid, notes, delayMs: valid ? delays[i] : null,
      levelDb: valid ? levels[i]! - base : null, polarity: valid && sign !== null ? (sign * majority as 1 | -1) : null,
      snrDb: g.length ? Math.min(...g.map((r) => r.snrDb)) : null,
      bandsDb: valid && c.role === 'satellite' ? bands.map((_, b) => median(g.map((r) => r.bandsDb[b])) - median(g.map((r) => r.levelDb))) : [] };
  });
  return { calibrated, positions, bandNames: bands.map((b) => b[0]), speakers, proposal: propose(channels, speakers) };
}

/**
 * Vorschlag: alle Satelliten auf den spätesten verzögern und auf den leisesten absenken
 * (höchstens 6 dB unter den Median, damit ein schwacher Lautsprecher nicht alle drosselt).
 * Subs: Laufzeit nur aus dem Raumplan (der Sweep löst sie im Bass zu grob auf), kein Pegel.
 */
function propose(channels: readonly MeasureChannel[], speakers: readonly MeasuredSpeaker[]): SpatialCalibration | null {
  const sats = speakers.filter((s) => s.role === 'satellite');
  // Ein fehlender oder verdächtiger Satellit macht den Abgleich aller unbrauchbar.
  if (!sats.length || sats.some((s) => !s.valid || s.delayMs === null || s.levelDb === null || s.notes.some((n) => n.startsWith('Laufzeit')))) return null;
  const latest = Math.max(...sats.map((s) => s.delayMs!)), target = Math.max(-6, Math.min(...sats.map((s) => s.levelDb!)));
  if (latest - Math.min(...sats.map((s) => s.delayMs!)) > CORRECTION_MAX_DELAY_MS) return null;
  const far = Math.max(...channels.filter((c) => c.role === 'satellite').map((c) => c.distanceM));
  const round = (v: number, d: number) => Math.round(v * d) / d;
  const list: Record<string, SpeakerCorrection> = {};
  speakers.forEach((s, i) => {
    list[s.id] = s.role === 'satellite'
      ? { trimDb: round(Math.max(CORRECTION_MIN_TRIM_DB, Math.min(0, target - s.levelDb!)), 10), delayMs: round(latest - s.delayMs!, 100), polarity: s.polarity ?? 1 }
      : { trimDb: 0, delayMs: round(Math.min(CORRECTION_MAX_DELAY_MS, Math.max(0, (far - channels[i].distanceM) / SOUND_MPS * 1000)), 100), polarity: 1 };
  });
  return { enabled: true, channels: list };
}

/** Bericht als CSV (nur auf Nutzeraktion). */
export function measurementToCsv(r: MeasurementResult): string {
  const f = (v: number | null, d: number) => (v === null ? '' : v.toFixed(d));
  return [`# spatialMONK Einmessung; ${r.positions} Mikrofonposition(en); ${r.calibrated ? 'mit Kalibrierdatei' : 'ohne Kalibrierdatei'}; Pegel relativ, kein Schalldruck`,
    ['Kanal', 'Lautsprecher', 'gueltig', 'Laufzeit_ms_relativ', 'Pegel_dB_relativ', 'Polaritaet', 'Rauschabstand_dB', ...r.bandNames.map((b) => `Band_${b}_dB`), 'Hinweise'].join(','),
    ...r.speakers.map((s) => [s.id, s.speaker, s.valid ? 1 : 0, f(s.delayMs, 3), f(s.levelDb, 2), s.polarity ?? '', f(s.snrDb, 1),
      ...r.bandNames.map((_, b) => f(s.bandsDb[b] ?? null, 1)), `"${s.notes.join('; ')}"`].join(','))].join('\n') + '\n';
}
