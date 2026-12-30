/**
 * audioMONASTRY · SFZ-Voice-Bridge (AUDIO-P1-002 · aus `audioEngine` ausgelagert)
 * =============================================================================
 * Verwaltet SFZ-Instrumente (Sample-Map-Voices) im Realtime-Pfad und den
 * 64-MB-Streaming-Cache für große Samples. Ohne Engine-Zustand: Sample-Rate und
 * V2-Live-Sink werden hereingereicht, die Bank-Factory ist für Tests injizierbar.
 *
 * RT-AUDIT-P1-010: Der SFZ-Text wird HIER (Main-Thread) genau einmal geparst.
 * Der V2-Sink bekommt nur die fertige Regionen-Tabelle und Kopien der Quellen
 * per Transfer (`loadSfzRegions`) – kein Parsing und kein Klonen großer Arrays
 * im Audio-Thread. Der Aufrufer behält seine Quell-Arrays.
 */
import { SfzVoiceBank } from '../core/instrument/sfzVoice';
import { parseSfz } from '../core/instrument/sfzParser';
import type { SfzRegion } from '../core/instrument/sfzRegion';
import { SfzSampleCache, planChunkRanges } from '../core/sampler/sfzStreaming';
import { copySfzSources, type V2LiveSink } from '../core/audio/backends/V2LiveSink';
import type { TrackType } from '../types';

export interface SfzBridgeDeps {
  getSampleRate(): number;
  getSink(): V2LiveSink;
  /** Injizierbar für Tests (Default: echter `SfzVoiceBank`). */
  createBank?(sampleRate: number): SfzVoiceBank;
}

/** Zwischenspeicher-Größe des SFZ-Streaming-Caches (Bytes). */
const SFZ_STREAM_CACHE_BYTES = 64 * 1024 * 1024;

export class SfzBridge {
  private bank: SfzVoiceBank | null = null;
  private v2Channel: TrackType = 'channel4';
  private loaded: { regions: SfzRegion[]; sources: Record<string, Float32Array> } | null = null;
  private readonly cache = new SfzSampleCache<Float32Array>(SFZ_STREAM_CACHE_BYTES);

  constructor(private readonly deps: SfzBridgeDeps) {}

  /** Kanal, auf dem das geladene SFZ-Instrument als V2-Quelle läuft. */
  get channel(): TrackType {
    return this.v2Channel;
  }

  /** SFZ-Instrument laden (Text + Sample-Buffer-Map) und als V2-Quelle registrieren. */
  load(sfzText: string, sources: Record<string, Float32Array>, channel: TrackType = 'channel4'): string[] {
    try {
      const bank = this.deps.createBank
        ? this.deps.createBank(this.deps.getSampleRate())
        : new SfzVoiceBank(this.deps.getSampleRate());
      // RT-AUDIT-P1-010: einmal im Main-Thread parsen, Regionen weiterreichen.
      const parsed = parseSfz(sfzText);
      bank.loadParsed(parsed.regions, sources);
      this.bank = bank;
      this.v2Channel = channel;
      // Phase 3 Rest: SFZ-Bank auch im V2-Sink als Quelle ablegen – fertige
      // Regionen + kopierte Quellen per Transfer (die Bank hier behält die Originale).
      this.loaded = { regions: parsed.regions, sources };
      this.resend();
      return parsed.errors;
    } catch {
      return ['SFZ konnte nicht geladen werden'];
    }
  }

  /** Frischer Prozessor (Verbinden, Neuaufbau): er kennt das Instrument noch nicht. */
  resend(): void {
    const sink = this.deps.getSink();
    if (this.loaded && sink.isConnected) sink.loadSfzRegions(this.v2Channel, this.loaded.regions, copySfzSources(this.loaded.sources));
  }

  noteOn(note: number, velocity = 100): void {
    this.bank?.noteOn(note, velocity);
    this.deps.getSink().sfzNoteOn(this.v2Channel, note, velocity);
  }

  noteOff(note: number): void {
    this.bank?.noteOff(note);
    this.deps.getSink().sfzNoteOff(this.v2Channel, note);
  }

  /** Legt dekomprimierte SFZ-Sample-Daten in den LRU-Cache. */
  cacheSample(key: string, data: Float32Array, bytes: number): void {
    this.cache.put(key, data, bytes);
  }

  /** Holt gecachte SFZ-Sample-Daten (LRU-Reihenfolge wird aufgefrischt). */
  cachedSample(key: string): Float32Array | undefined {
    return this.cache.get(key);
  }

  /** Chunk-Plan für große SFZ-Samples (HTTP-Range + Worker-Decode). */
  planChunks(totalBytes: number, chunkBytes?: number) {
    return planChunkRanges(totalBytes, chunkBytes);
  }
}
