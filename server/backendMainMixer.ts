import { BACKEND_MAIN_RATES, type BackendMainRate } from '../src/core/transport/backendMainProtocol';
import { BackendMainProcessors, type MainProcessorSnapshot } from './backendMainProcessors';

const MIN_SAMPLE = -8388608;
const MAX_SAMPLE = 8388607;
/** `samples`: interleaved stereo PCM24 values decoded once at enqueue; `bytes`: original wire size for budgets. */
interface Segment { start: number; end: number; samples: Int32Array; bytes: number }
interface Track { /** Reused per-block buffers (Float32 aligned source, coverage mask). */ aligned?: Float32Array; mask?: Uint8Array; sequence: number; segments: Segment[]; bytes: number; /** War das letzte Frame des vorigen Blocks abgedeckt? (undefined = noch kein Block) */ tailCovered?: boolean; /** Hat die Spur schon Audio geliefert? Der Start eines neuen Stroms bleibt bitgleich. */ hasPlayed?: boolean }
/**
 * R16 §P3: numbers only. The waveform telemetry never carries audio frames; the
 * frontend must show "unknown" rather than fall back to a local meter reading.
 * R20: truePeakL/truePeakR now populated from limiter True-Peak detection (4x oversampling).
 */
interface MainWaveform { frame: number; frames: number; sampleRate: number; peakL: number; peakR: number; rmsL: number; rmsR: number; clipped: number; truePeakL?: number; truePeakR?: number }
/** Arbeit der Master-Stufe im Block (dB): größte Reduktion von Kompressorstufe und Limiter (fehlen bei
 *  ausgeschaltetem Limiter), dazu der Gain aus „Lautheit angleichen“ (0 = aus). */
/** Pegelreduktionen des Blocks: Master-Limiter samt Kompressorstufe, dazu die Mastering-Ketten von masterMONK (Multiband/Glue) und dspMONK. */
export interface MainMasterReport { compressorDb?: number; limiterDb?: number; makeupDb: number; glueDb: number; mbLowDb: number; mbMidDb: number; mbHighDb: number; dspCompDb: number; dspMbDb: number; dspLimiterDb: number }
const suiteReductions = ({ master, dsp }: BackendMainProcessors['lastReport']['suites']) => ({
  glueDb: master.compDb, mbLowDb: master.bandDb[0], mbMidDb: master.bandDb[1], mbHighDb: master.bandDb[2],
  dspCompDb: dsp.compDb, dspMbDb: Math.max(dsp.bandDb[0], dsp.bandDb[1], dsp.bandDb[2]), dspLimiterDb: dsp.limiterDb,
});
export interface MainMixResult { startFrame: number; frames: number; pcm: Buffer; clippedSamples: number; missingSamples: number; missingSamplesByTrack: Map<string, number>; waveform: MainWaveform; master: MainMasterReport }
/** R20: True-Peak to linear amplitude conversion factor. */
const TP_LIN_FACTOR = Math.LN10 / 20;

/** Bounded, sample-aligned stereo timeline. Gaps are silence; overlapping input is rejected. */
export class BackendMainMixer {
  readonly sampleRate: BackendMainRate;
  readonly maxAheadFrames: number;
  readonly maxPacketFrames: number;
  readonly maxTracks = 16;
  frame = 0;
  private tracks = new Map<string, Track>();
  readonly processors: BackendMainProcessors;
  /** Reused output buffer (only with `reuseOutput`: the caller copies `pcm` before the next `mix`). */
  private outputPcm: Buffer | undefined;
  /**
   * `fadeSamples`: fixed gap-ramp length; without it the legacy `min(192, 10 % of the block)` applies.
   * `reuseOutput`: return the same `pcm` Buffer every block (worker copies it into a transferable).
   */
  constructor(sampleRate: BackendMainRate = 96000, private readonly processorSnapshot?: () => MainProcessorSnapshot, private readonly options: { fadeSamples?: number; reuseOutput?: boolean } = {}) {
    if (!BACKEND_MAIN_RATES.includes(sampleRate)) throw new Error('Unsupported sample rate');
    this.sampleRate = sampleRate;
    this.maxAheadFrames = sampleRate * 2;
    this.maxPacketFrames = Math.ceil(sampleRate / 4);
    this.processors = new BackendMainProcessors(sampleRate);
  }
  /** `shift`: TODO 3.1 Headroom – 0 für `BMA1`, 2 für `BMA2` (Werte ×4, bis ±4,0 = +12,04 dBFS). */
  enqueue(trackId: string, sequence: number, startFrame: number, pcm: Uint8Array, shift = 0): void {
    if (shift !== 0 && shift !== 2) throw new Error('Invalid Main input headroom');
    const frames = pcm.byteLength / 6;
    if (!trackId || !Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(startFrame) || startFrame < this.frame || !Number.isInteger(frames) || frames < 1 || frames > this.maxPacketFrames || startFrame + frames > this.frame + this.maxAheadFrames) throw new Error('Invalid or out-of-window Main input');
    let track = this.tracks.get(trackId);
    if (!track) {
      if (this.tracks.size >= this.maxTracks) throw new Error('Main track limit');
      track = { sequence: -1, segments: [], bytes: 0 }; this.tracks.set(trackId, track);
    }
    if (sequence <= track.sequence || track.segments.some(s => startFrame < s.end && startFrame + frames > s.start) || track.bytes + pcm.byteLength > this.maxAheadFrames * 6 || track.segments.length >= 256) throw new Error('Duplicate, overlapping, or full Main input');
    track.sequence = sequence;
    const samples = new Int32Array(frames * 2);
    for (let i = 0, o = 0; i < samples.length; i++, o += 3) samples[i] = (((pcm[o] | (pcm[o + 1] << 8) | (pcm[o + 2] << 16)) << 8) >> 8) * (1 << shift);
    const segment: Segment = { start: startFrame, end: startFrame + frames, samples, bytes: pcm.byteLength };
    // Segments stay sorted by start; packets normally arrive in order, so this is an append.
    let at = track.segments.length;
    while (at > 0 && track.segments[at - 1].start > startFrame) at--;
    track.segments.splice(at, 0, segment);
    track.bytes += pcm.byteLength;
  }
  /** Disconnect retains queued audio; callers may discard explicitly when authorization changes. */
  removeTrack(trackId: string): void { this.tracks.delete(trackId); }
  /** Free disconnected track slots only after their queued samples have played. */
  pruneDrainedTracks(active: ReadonlySet<string>): void {
    for (const [id, track] of this.tracks) if (!active.has(id) && track.segments.length === 0) this.tracks.delete(id);
  }
  mix(frames: number): MainMixResult {
    if (!Number.isInteger(frames) || frames < 1 || frames > this.maxPacketFrames) throw new Error('Invalid mix size');
    const startFrame = this.frame, end = startFrame + frames;
    const sources = new Map<string, Float32Array>();
    const missingSamplesByTrack = new Map<string, number>();
    let covered = 0;
    // 1–2 ms crossfade at gap boundaries to avoid clicks (192 samples @ 96 kHz = 2 ms)
    const FADE_SAMPLES = this.options.fadeSamples ?? Math.min(192, Math.floor(frames * 0.1));
    for (const [id, track] of this.tracks) {
      if (!track.aligned || track.aligned.length !== frames * 2) { track.aligned = new Float32Array(frames * 2); track.mask = new Uint8Array(frames); }
      else { track.aligned.fill(0); track.mask!.fill(0); }
      const aligned = track.aligned;
      sources.set(id, aligned);
      let trackCovered = 0;
      // Abdeckung je Frame aus den tatsächlich eingetroffenen Paketen. Die
      // Lückenerkennung darf NICHT am Samplewert hängen: exakte Nullen sind in
      // echtem Audio häufig (Nulldurchgänge nach PCM24-Quantisierung, digitale
      // Stille). Die frühere Erkennung `sample !== 0` löste bei jedem
      // Nulldurchgang Fades aus und senkte einen Block mit Lücke um ~50 dB ab.
      const coveredMask = track.mask!;
      for (const segment of track.segments) {
        const from = Math.max(startFrame, segment.start), to = Math.min(end, segment.end);
        const samples = segment.samples;
        for (let f = from; f < to; f++) {
          const src = (f - segment.start) * 2, dest = (f - startFrame) * 2;
          aligned[dest] = samples[src] / 8388608;
          aligned[dest + 1] = samples[src + 1] / 8388608;
          coveredMask[f - startFrame] = 1;
        }
        trackCovered += Math.max(0, to - from) * 2;
        covered += Math.max(0, to - from) * 2;
      }
      // In-place compaction (same order and result as filter, no new array per track and block).
      { const list = track.segments; let kept = 0;
        for (let i = 0; i < list.length; i++) { const s = list[i]; if (s.end <= end) track.bytes -= s.bytes; else list[kept++] = s; }
        list.length = kept; }
      // Kurze lineare Rampen nur an echten Lückenrändern: Einblenden nach einer
      // Lücke in einem laufenden Strom (auch über die Blockgrenze, `tailCovered`;
      // der erste Frame eines neuen Stroms bleibt bitgleich), Ausblenden vor einer
      // Lücke innerhalb des Blocks (Blockgrenze: Vorschau unten).
      if (FADE_SAMPLES > 0 && trackCovered > 0) {
        let playedBefore = track.hasPlayed === true;
        let i = 0;
        while (i < frames) {
          if (!coveredMask[i]) { i++; continue; }
          let runEnd = i;
          while (runEnd < frames && coveredMask[runEnd]) runEnd++;
          const runLen = runEnd - i;
          const gapBefore = playedBefore && (i > 0 || track.tailCovered === false);
          const gapAfter = runEnd < frames;
          if (gapBefore) {
            const len = Math.min(FADE_SAMPLES, runLen);
            for (let f = 0; f < len; f++) {
              const g = (f + 1) / (len + 1);
              aligned[(i + f) * 2] *= g; aligned[(i + f) * 2 + 1] *= g;
            }
          }
          if (gapAfter) {
            const len = Math.min(FADE_SAMPLES, runLen);
            for (let f = 0; f < len; f++) {
              const g = (len - f) / (len + 1);
              const j = runEnd - len + f;
              aligned[j * 2] *= g; aligned[j * 2 + 1] *= g;
            }
          }
          playedBefore = true;
          i = runEnd;
        }
      }
      // TODO 3.1: Ausblenden vor einer Lücke genau an der Blockgrenze. Der
      // Main-Vorlauf (1 s) hält künftige Pakete bereits in der Warteschlange;
      // fehlt das erste Frame des nächsten Blocks, wird das Blockende jetzt
      // ausgeblendet – ohne zusätzliche Latenz. Ohne Lücke bitgleich.
      // (Segmente mit Ende ≤ Blockende sind oben bereits entfernt.)
      if (FADE_SAMPLES > 0 && coveredMask[frames - 1] === 1) {
        let nextCovered = false;
        const list = track.segments;
        for (let k = 0; k < list.length; k++) { const s = list[k]; if (s.start <= end && s.end > end) { nextCovered = true; break; } }
        // Nur mit Vorlauf: liegen spätere Pakete schon vor, ist die Lücke sicher.
        // Ohne Folgedaten (Stromende oder verspätetes Paket) bleibt es wie bisher.
        if (!nextCovered && list.length > 0) {
          let runStart = frames - 1;
          while (runStart > 0 && coveredMask[runStart - 1]) runStart--;
          const len = Math.min(FADE_SAMPLES, frames - runStart);
          for (let f = 0; f < len; f++) {
            const g = (len - f) / (len + 1);
            const j = frames - len + f;
            aligned[j * 2] *= g; aligned[j * 2 + 1] *= g;
          }
        }
      }
      if (trackCovered > 0) track.hasPlayed = true;
      track.tailCovered = coveredMask[frames - 1] === 1;
      missingSamplesByTrack.set(id, frames * 2 - trackCovered);
    }
    const sum = this.processors.process(sources, this.processorSnapshot?.() ?? {}, frames);
    let peakL = 0, peakR = 0, sumL = 0, sumR = 0;
    const pcm = this.options.reuseOutput ? (this.outputPcm?.length === frames * 6 ? this.outputPcm : (this.outputPcm = Buffer.alloc(frames * 6))) : Buffer.allocUnsafe(frames * 6); let clippedSamples = 0;
    for (let i = 0; i < sum.length; i++) {
      const sample = sum[i] * 8388608;
      if (!Number.isFinite(sample)) throw new Error('Non-finite Main processor output');
      const rounded = Math.round(sample);
      const value = Math.max(MIN_SAMPLE, Math.min(MAX_SAMPLE, rounded));
      if (value !== rounded) clippedSamples++;
      const clean = value / 8388608;
      if ((i & 1) === 0) { const a = clean < 0 ? -clean : clean; if (a > peakL) peakL = a; sumL += clean * clean; }
      else { const a = clean < 0 ? -clean : clean; if (a > peakR) peakR = a; sumR += clean * clean; }
      const o = i * 3; pcm[o] = value & 0xff; pcm[o + 1] = (value >> 8) & 0xff; pcm[o + 2] = (value >> 16) & 0xff;
    }
    // R20: Extract True-Peak from limiter report (4x oversampled)
    const limiterReport = this.processors.lastReport.limiter;
    const truePeakDb = limiterReport?.truePeakDb;
    // Convert dB to linear amplitude for frontend display
    // True-Peak is the max of both channels' oversampled peaks
    const truePeakLin = truePeakDb && truePeakDb > -140 ? Math.exp(truePeakDb * TP_LIN_FACTOR) : (peakL > peakR ? peakL : peakR);
    const waveform: MainWaveform = {
      frame: startFrame, frames, sampleRate: this.sampleRate,
      peakL, peakR, rmsL: Math.sqrt(sumL / frames), rmsR: Math.sqrt(sumR / frames), clipped: clippedSamples,
      // R20: True-Peak from 4x oversampling detector
      truePeakL: truePeakDb !== undefined ? truePeakLin : undefined,
      truePeakR: truePeakDb !== undefined ? truePeakLin : undefined
    };
    this.frame = end;
    return { startFrame, frames, pcm, clippedSamples, missingSamples: this.tracks.size * frames * 2 - covered, missingSamplesByTrack, waveform, master: { compressorDb: limiterReport?.compressorDb, limiterDb: limiterReport?.gainReductionDb, makeupDb: this.processors.lastReport.makeupDb, ...suiteReductions(this.processors.lastReport.suites) } };
  }
}