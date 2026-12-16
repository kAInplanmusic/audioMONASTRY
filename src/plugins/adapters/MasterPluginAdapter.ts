import type { PluginState } from '../types';
import type { PluginAudioBlock, PluginManifest, PluginParameterValue } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import { requestMasterGainDb } from '../../core/session/masterLevelSession';
import { v2MasteringLookaheadSamples } from '../../core/audio/live/v2Pdc';
import { TRUE_PEAK_TAPS, TruePeakDetector } from '../../core/dsp/truePeak';
import { KWeightingFilter, bs1770ChannelWeight } from '../../core/dsp/kWeighting';

/** Höchste unterstützte Rate für den vorallokierten Lookahead-Ring. */
const MAX_SAMPLE_RATE = 192000;
/** Kanäle mit vorallokiertem Ring; weitere Kanäle bleiben unangetastet. */
const MAX_CHANNELS = 8;
const DEFAULT_SAMPLE_RATE = 48000;
const RING_CAPACITY = v2MasteringLookaheadSamples(MAX_SAMPLE_RATE) + 1;

/** Lautheitsmessung: 100-ms-Hops, Momentary = 4 Hops, Short-term = 30 Hops (BS.1770-4/EBU R128). */
const HOP_SEC = 0.1;
const MOMENTARY_HOPS = 4;
const SHORT_TERM_HOPS = 30;
/** Integrated-Gating-Histogramm: 0,1-LU-Klassen von −70 bis +10 LUFS. */
const HIST_MIN_LUFS = -70;
const HIST_BINS = 800;
/** Make-up-Gain: Grenzen, Rampengeschwindigkeit (dB/s), Zielbereich. */
export const MASTER_MAKEUP_LIMIT_DB = 12;
export const MASTER_MAKEUP_SLEW_DB_PER_SEC = 2;
const TARGET_MIN_LUFS = -30;
const TARGET_MAX_LUFS = -5;

const blockLufs = (meanSquare: number): number => (meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : -Infinity);

/** Gemeinsamer, veränderbarer Latenzwert für das instanzeigene Manifest. */
interface LatencyCell { value: number }

/**
 * masterMONK – Lookahead-Limiter (kanonische ID `master`).
 *
 * - Echte Verzögerungsleitung: `v2MasteringLookaheadSamples(sampleRate)` Frames
 *   (240 bei 48 kHz, 480 bei 96 kHz). `manifest.latencySamples` meldet genau
 *   diesen Wert bei der laufenden Rate; im OFF-Zustand 0 (wie
 *   `processingNodes.latencySamplesAt`: inaktive Stufe = keine Latenz).
 * - Stereo-verkoppelte Hüllkurve: Zielgain je Frame aus max(|L|,|R|,…), gleitendes
 *   Minimum über das Lookahead-Fenster, identischer Gain auf allen Kanälen.
 * - Attack/Release aus der Rate des Blocks (ms bleiben ratenunabhängig).
 * - Ceiling (`limiter_threshold`, dBTP) gilt als True-Peak: der Detektorpfad
 *   schätzt Zwischenwerte per 4×-Polyphasen-FIR (BS.1770-4, `core/dsp/truePeak`).
 *   Der Audiopfad bleibt auf Basisrate; die FIR-Verzögerung (≤ 12 Frames) liegt
 *   innerhalb des bestehenden Lookahead-Fensters → keine zusätzliche Latenz.
 *   Die harte Sample-Peak-Sicherung bleibt.
 * - Lautheit: K-bewertete Messung des Eingangs (nach `gain`, vor Make-up) –
 *   Momentary/Short-term/Integrated (Gating −70 LUFS / −10 LU), immer aktiv
 *   (nur Anzeige, ändert das Audio nicht).
 * - Make-up ist Opt-in: nur mit `loudness_follow` (Vorgabe aus) UND gesetztem
 *   `target_loudness` folgt der Gain vor dem Limiter `target − ShortTerm`,
 *   begrenzt auf ±12 dB, in dB rampenförmig (2 dB/s, kein Sprung). Stille
 *   (< −70 LUFS) hält den Wert. Aus = bitgleich zum Pfad ohne Make-up
 *   (Presets tragen ein Ziel, das allein darf nichts nachregeln).
 * - `strength` (0..100 %, Vorgabe 100) skaliert die Gain-Reduktion:
 *   g = 1 - s·(1 - g_limiter). Die harte Ceiling-Sicherung bleibt davon
 *   unberührt (bei s < 100 % übernimmt sie die Restspitzen).
 * - `process()` allokiert nicht (Ring/Deque im Konstruktor vorallokiert).
 */
export class MasterPluginAdapter extends BasePluginAdapter {
  public static readonly MANIFEST: PluginManifest = {
    id: 'master',
    name: 'masterMONK',
    version: '1.1.0',
    kind: 'audio-processor',
    capabilities: ['audio-processor'],
    latencySamples: v2MasteringLookaheadSamples(DEFAULT_SAMPLE_RATE), // 240 bei 48 kHz
    tailSamples: 0,
  };

  private readonly latency: LatencyCell;
  private readonly ring: Float32Array[] = [];
  private ringPos = 0;
  private lookahead = v2MasteringLookaheadSamples(DEFAULT_SAMPLE_RATE);
  private sampleRate = DEFAULT_SAMPLE_RATE;
  private primed = false;

  // Gleitendes Minimum (monotone Deque) der Zielgains über das Lookahead-Fenster.
  private readonly dqValue = new Float32Array(RING_CAPACITY + 1);
  private readonly dqIndex = new Float64Array(RING_CAPACITY + 1);
  private dqHead = 0;
  private dqSize = 0;
  private frameIndex = 0;

  private gainState = 1;

  // True-Peak-Detektoren (nur Detektorpfad).
  private readonly tp: TruePeakDetector[] = [];

  // Lautheit (K-bewertet, Eingang vor Make-up).
  private readonly kFilters: KWeightingFilter[] = [];
  /** BS.1770 G_i je Kanal; nur bei Kanalzahl-Wechsel neu belegt (keine Allokation). */
  private readonly kWeights = new Float64Array(MAX_CHANNELS).fill(1);
  private kWeightsFor = -1;
  private readonly hopMeanSquare = new Float64Array(SHORT_TERM_HOPS);
  private readonly histCount = new Float64Array(HIST_BINS);
  private readonly histEnergy = new Float64Array(HIST_BINS);
  private hopFrames = Math.round(HOP_SEC * DEFAULT_SAMPLE_RATE);
  private hopPos = 0;
  private hopFill = 0;
  private hopsFilled = 0;
  private hopEnergy = 0;
  private momentary = -Infinity;
  private shortTerm = -Infinity;

  // Make-up-Gain (dB-Rampe).
  private makeupDb = 0;
  private makeupTargetDb = 0;
  private makeupLin = 1;

  constructor() {
    const latency: LatencyCell = { value: MasterPluginAdapter.MANIFEST.latencySamples };
    super({
      ...MasterPluginAdapter.MANIFEST,
      get latencySamples() { return latency.value; },
    });
    this.latency = latency;
    for (let c = 0; c < MAX_CHANNELS; c++) {
      this.ring.push(new Float32Array(RING_CAPACITY));
      this.tp.push(new TruePeakDetector());
      this.kFilters.push(new KWeightingFilter(DEFAULT_SAMPLE_RATE));
    }
  }

  /** Aktuelle Lookahead-Tiefe in Frames (unabhängig vom Zustand). */
  public get lookaheadSamples(): number {
    return this.lookahead;
  }

  /** Momentary-Lautheit (400 ms) des Eingangs in LUFS (−Infinity ohne Signal). */
  public get momentaryLufs(): number {
    return this.momentary;
  }

  /** Short-term-Lautheit (3 s) des Eingangs in LUFS. */
  public get shortTermLufs(): number {
    return this.shortTerm;
  }

  /** Integrierte Lautheit mit BS.1770-4-Gating (absolut −70 LUFS, relativ −10 LU). */
  public get integratedLufs(): number {
    let n = 0;
    let e = 0;
    for (let b = 0; b < HIST_BINS; b++) { n += this.histCount[b]; e += this.histEnergy[b]; }
    if (n === 0) return -Infinity;
    const rel = blockLufs(e / n) - 10;
    const start = Math.max(0, Math.ceil((rel - HIST_MIN_LUFS) * 10));
    n = 0; e = 0;
    for (let b = start; b < HIST_BINS; b++) { n += this.histCount[b]; e += this.histEnergy[b]; }
    return n === 0 ? -Infinity : blockLufs(e / n);
  }

  /** Aktueller Make-up-Gain in dB (0 ohne Lautheitsziel). */
  public get makeupGainDb(): number {
    return this.makeupDb;
  }

  override setState(next: PluginState): void {
    const wasOff = this.state === 'OFF';
    super.setState(next);
    if (wasOff && next !== 'OFF') this.resetDsp();
    this.updateLatency();
  }

  override restore(snapshot: Parameters<BasePluginAdapter['restore']>[0]): void {
    const wasOff = this.state === 'OFF';
    super.restore(snapshot);
    if (wasOff && this.state !== 'OFF') this.resetDsp();
    this.updateLatency();
  }

  protected override onParameter(parameter: PluginParameterValue): void {
    const value = this.numberParam(parameter, 0);
    if (parameter.name === 'masterVolumeDb') {
      // TODO 3.5: masterMONK-Gain nur über den Session-Stand (`backendMain.gain`, Halter-geprüft).
      requestMasterGainDb(Math.max(-48, Math.min(12, value)));
    } else if (parameter.name === 'inputGain') {
      this.audio.updateMasterMe({ input_gain: value });
    }
    // limiter_threshold / attack / release / gain / strength / target_loudness werden
    // in `parameters` gehalten und im nächsten Block gelesen.
  }

  /**
   * Eigene Bypass-Behandlung: der trockene Anteil kommt aus derselben
   * Verzögerungsleitung, damit Wet/Dry phasengleich bleiben und die gemeldete
   * Latenz für jede Bypass-Stellung stimmt (keine Allokation, anders als der
   * Basispfad mit Dry-Kopie).
   */
  override process(block: PluginAudioBlock): PluginAudioBlock {
    this.assertNotDisposed();
    if (this.state === 'OFF') return block;
    return this.onProcess(block);
  }

  protected override onProcess(block: PluginAudioBlock): PluginAudioBlock {
    this.configureRate(block.sampleRate);

    const gain = this.clampValue(this.numberFromParameters('gain', 1), 0, 2);
    const ceilingDb = this.clampValue(this.numberFromParameters('limiter_threshold', -1), -6, 0);
    const attackMs = this.clampValue(this.numberFromParameters('attack', 5), 0.5, 30);
    const releaseMs = this.clampValue(this.numberFromParameters('release', 80), 20, 300);
    const bypass = this.clampValue(Number(this.parameters['bypass'] ?? 0), 0, 1);
    const strength = this.clampValue(this.numberFromParameters('strength', 100), 0, 100) / 100;
    const targetRaw = this.numberFromParameters('target_loudness', Number.NaN);
    const follow = this.parameters['loudness_follow'];
    const hasTarget = (follow === true || follow === 1) && Number.isFinite(targetRaw);
    const targetLufs = hasTarget ? this.clampValue(targetRaw, TARGET_MIN_LUFS, TARGET_MAX_LUFS) : 0;
    if (!hasTarget) this.makeupTargetDb = 0;
    const slewPerFrame = MASTER_MAKEUP_SLEW_DB_PER_SEC / this.sampleRate;

    const ceiling = Math.pow(10, ceilingDb / 20);
    const framesPerMs = this.sampleRate / 1000;
    // Attack höchstens so lang wie das Lookahead-Fenster, sonst ist die Spitze
    // vor Erreichen des Zielgains schon durch.
    // Die True-Peak-FIR meldet eine Spitze bis zu TRUE_PEAK_TAPS Frames später.
    const attackFrames = Math.max(1, Math.min(attackMs * framesPerMs, this.lookahead - TRUE_PEAK_TAPS) / 4);
    const attackCoeff = Math.exp(-1 / attackFrames);
    const releaseCoeff = Math.exp(-1 / (releaseMs * framesPerMs));

    const channels = block.channels;
    const chCount = Math.min(channels.length, MAX_CHANNELS);
    const frames = chCount > 0 ? channels[0].length : 0;
    if (chCount !== this.kWeightsFor) {
      for (let c = 0; c < MAX_CHANNELS; c++) this.kWeights[c] = bs1770ChannelWeight(c, chCount);
      this.kWeightsFor = chCount;
    }
    const kWeights = this.kWeights;
    const L = this.lookahead;
    const window = L + 1;
    const cap = this.dqValue.length;

    for (let i = 0; i < frames; i++) {
      // 1) Eingang (mit Vorverstärkung) in den Ring, Spitzenwert verkoppelt.
      let peak = 0;
      const writePos = this.ringPos;
      let readPos = writePos - L;
      if (readPos < 0) readPos += RING_CAPACITY;
      // Make-up nur aktiv mit Ziel oder während der Rückrampe → ohne Ziel bitgleich.
      const makeupActive = hasTarget || this.makeupDb !== 0;
      if (makeupActive && this.makeupDb !== this.makeupTargetDb) {
        const d = this.makeupTargetDb - this.makeupDb;
        this.makeupDb = d > slewPerFrame ? this.makeupDb + slewPerFrame
          : d < -slewPerFrame ? this.makeupDb - slewPerFrame : this.makeupTargetDb;
        this.makeupLin = Math.pow(10, this.makeupDb / 20);
      }
      const makeup = this.makeupLin;
      let kSum = 0;
      for (let c = 0; c < chCount; c++) {
        let x = channels[c][i] * gain;
        if (!Number.isFinite(x)) x = 0;
        const k = this.kFilters[c].process(x);
        kSum += kWeights[c] * (k * k); // G_i = 1 bei Mono/Stereo → bitgleich
        if (makeupActive) x *= makeup;
        this.ring[c][writePos] = x;
        const a = x < 0 ? -x : x;
        if (a > peak) peak = a;
        const t = this.tp[c].push(x);
        if (t > peak) peak = t;
      }
      this.hopEnergy += kSum;
      if (++this.hopPos >= this.hopFrames) this.finishHop(hasTarget, targetLufs);

      // 2) Zielgain dieses Frames und gleitendes Minimum über L+1 Frames.
      const target = peak > ceiling ? ceiling / peak : 1;
      const n = this.frameIndex++;
      while (this.dqSize > 0) {
        const tail = (this.dqHead + this.dqSize - 1) % cap;
        if (this.dqValue[tail] >= target) this.dqSize--; else break;
      }
      const slot = (this.dqHead + this.dqSize) % cap;
      this.dqValue[slot] = target;
      this.dqIndex[slot] = n;
      this.dqSize++;
      while (this.dqSize > 0 && this.dqIndex[this.dqHead] <= n - window) {
        this.dqHead = (this.dqHead + 1) % cap;
        this.dqSize--;
      }
      const windowMin = this.dqValue[this.dqHead];

      // 3) Hüllkurve: schnell nach unten, Release nach oben.
      let g = this.gainState;
      if (windowMin < g) g = windowMin + (g - windowMin) * attackCoeff;
      else g = windowMin + (g - windowMin) * releaseCoeff;
      this.gainState = g;
      // Stärke skaliert nur die Reduktion; der Hüllkurvenzustand bleibt voll.
      const applied = 1 - strength * (1 - g);

      // 4) Verzögertes Signal mit identischem Gain; Ceiling hart sichern.
      for (let c = 0; c < chCount; c++) {
        const dry = this.ring[c][readPos];
        let y = dry * applied;
        if (y > ceiling) y = ceiling;
        else if (y < -ceiling) y = -ceiling;
        channels[c][i] = bypass > 0 ? y * (1 - bypass) + dry * bypass : y;
      }

      this.ringPos = writePos + 1 === RING_CAPACITY ? 0 : writePos + 1;
    }
    return block;
  }

  /** 100-ms-Hop abschließen: Momentary/Short-term, Gating-Histogramm, Make-up-Ziel. */
  private finishHop(hasTarget: boolean, targetLufs: number): void {
    const slot = this.hopFill;
    this.hopMeanSquare[slot] = this.hopEnergy / this.hopFrames;
    this.hopFill = slot + 1 === SHORT_TERM_HOPS ? 0 : slot + 1;
    if (this.hopsFilled < SHORT_TERM_HOPS) this.hopsFilled++;
    this.hopEnergy = 0;
    this.hopPos = 0;

    let m = 0;
    let s = 0;
    for (let k = 0; k < this.hopsFilled; k++) {
      let idx = slot - k;
      if (idx < 0) idx += SHORT_TERM_HOPS;
      const v = this.hopMeanSquare[idx];
      s += v;
      if (k < MOMENTARY_HOPS) m += v;
    }
    if (this.hopsFilled >= MOMENTARY_HOPS) {
      const mMs = m / MOMENTARY_HOPS;
      this.momentary = blockLufs(mMs);
      // 400-ms-Blöcke mit 75 % Überlappung → Integrated-Gating (absolut −70 LUFS).
      if (this.momentary > HIST_MIN_LUFS) {
        const bin = Math.min(HIST_BINS - 1, Math.floor((this.momentary - HIST_MIN_LUFS) * 10));
        this.histCount[bin] += 1;
        this.histEnergy[bin] += mMs;
      }
    }
    this.shortTerm = blockLufs(s / this.hopsFilled);
    if (hasTarget && this.shortTerm > HIST_MIN_LUFS) {
      const want = targetLufs - this.shortTerm;
      this.makeupTargetDb = want > MASTER_MAKEUP_LIMIT_DB ? MASTER_MAKEUP_LIMIT_DB
        : want < -MASTER_MAKEUP_LIMIT_DB ? -MASTER_MAKEUP_LIMIT_DB : want;
    }
  }

  /** Setzt die Rate vorab (ohne Audio), damit die gemeldete Latenz vor dem ersten Block stimmt. */
  public prepare(sampleRate: number): void {
    this.assertNotDisposed();
    this.configureRate(sampleRate);
  }

  private configureRate(sampleRate: number): void {
    const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
    if (this.primed && sr === this.sampleRate) return;
    this.sampleRate = sr;
    this.lookahead = Math.min(RING_CAPACITY - 1, v2MasteringLookaheadSamples(sr));
    this.primed = true;
    this.hopFrames = Math.max(1, Math.round(HOP_SEC * sr));
    for (const f of this.kFilters) f.setSampleRate(sr);
    this.resetDsp();
    this.updateLatency();
  }

  private resetDsp(): void {
    for (const ch of this.ring) ch.fill(0);
    this.ringPos = 0;
    this.dqHead = 0;
    this.dqSize = 0;
    this.frameIndex = 0;
    this.gainState = 1;
    for (const d of this.tp) d.reset();
    for (const f of this.kFilters) f.reset();
    this.hopMeanSquare.fill(0);
    this.histCount.fill(0);
    this.histEnergy.fill(0);
    this.hopPos = 0;
    this.hopFill = 0;
    this.hopsFilled = 0;
    this.hopEnergy = 0;
    this.momentary = -Infinity;
    this.shortTerm = -Infinity;
    this.makeupDb = 0;
    this.makeupTargetDb = 0;
    this.makeupLin = 1;
  }

  private updateLatency(): void {
    this.latency.value = this.state === 'OFF' ? 0 : this.lookahead;
  }

  protected override async onCommand(command: {
    name: string;
    payload?: Record<string, unknown>;
  }): Promise<unknown> {
    if (command.name === 'preset') {
      const { MASTERING_PRESETS } = await import('../../data/masteringPresets');
      const wanted = String(command.payload?.preset ?? '').toLowerCase();
      const entries = Object.entries(MASTERING_PRESETS) as [
        string,
        { master_me: Record<string, number>; tone_shift: unknown },
      ][];
      const match = entries.find(([k]) => k.toLowerCase() === wanted) ?? entries[0];
      if (match) {
        const preset = match[1];
        this.audio.updateMasterMe(preset.master_me);
        this.audio.updateToneShiftEQ(preset.tone_shift as never);
        return { ok: true, preset: match[0] };
      }
      return { ok: false };
    }
    return super.onCommand(command);
  }
}
