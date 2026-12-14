import type { PluginState } from '../types';
import type { PluginAudioBlock, PluginManifest, PluginParameterValue } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import { v2MasteringLookaheadSamples } from '../../core/audio/live/v2Pdc';

/** Höchste unterstützte Rate für den vorallokierten Lookahead-Ring. */
const MAX_SAMPLE_RATE = 192000;
/** Kanäle mit vorallokiertem Ring; weitere Kanäle bleiben unangetastet. */
const MAX_CHANNELS = 8;
const DEFAULT_SAMPLE_RATE = 48000;
const RING_CAPACITY = v2MasteringLookaheadSamples(MAX_SAMPLE_RATE) + 1;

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
 * - Ceiling (`limiter_threshold`, dBTP-Knopf aus MasterRack) wird hart
 *   eingehalten (Sample-Peak).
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

  constructor() {
    const latency: LatencyCell = { value: MasterPluginAdapter.MANIFEST.latencySamples };
    super({
      ...MasterPluginAdapter.MANIFEST,
      get latencySamples() { return latency.value; },
    });
    this.latency = latency;
    for (let c = 0; c < MAX_CHANNELS; c++) this.ring.push(new Float32Array(RING_CAPACITY));
  }

  /** Aktuelle Lookahead-Tiefe in Frames (unabhängig vom Zustand). */
  public get lookaheadSamples(): number {
    return this.lookahead;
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
      this.audio.setMasterVolumeDb(Math.max(-48, Math.min(12, value)), 0.05);
    } else if (parameter.name === 'inputGain') {
      this.audio.updateMasterMe({ input_gain: value });
    }
    // limiter_threshold / attack / release / gain / target_loudness werden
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

    const ceiling = Math.pow(10, ceilingDb / 20);
    const framesPerMs = this.sampleRate / 1000;
    // Attack höchstens so lang wie das Lookahead-Fenster, sonst ist die Spitze
    // vor Erreichen des Zielgains schon durch.
    const attackFrames = Math.max(1, Math.min(attackMs * framesPerMs, this.lookahead) / 4);
    const attackCoeff = Math.exp(-1 / attackFrames);
    const releaseCoeff = Math.exp(-1 / (releaseMs * framesPerMs));

    const channels = block.channels;
    const chCount = Math.min(channels.length, MAX_CHANNELS);
    const frames = chCount > 0 ? channels[0].length : 0;
    const L = this.lookahead;
    const window = L + 1;
    const cap = this.dqValue.length;

    for (let i = 0; i < frames; i++) {
      // 1) Eingang (mit Vorverstärkung) in den Ring, Spitzenwert verkoppelt.
      let peak = 0;
      const writePos = this.ringPos;
      let readPos = writePos - L;
      if (readPos < 0) readPos += RING_CAPACITY;
      for (let c = 0; c < chCount; c++) {
        let x = channels[c][i] * gain;
        if (!Number.isFinite(x)) x = 0;
        this.ring[c][writePos] = x;
        const a = x < 0 ? -x : x;
        if (a > peak) peak = a;
      }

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
