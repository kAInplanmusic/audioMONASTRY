/**
 * audioMONASTRY · V2SampleClock
 * ==============================
 * Backend-unabhängiger, sample-genauer Step-Scheduler für V2 (Phase 2).
 *
 * Ersetzt die frühere `setInterval`-Schleife des GraphPlaybackEngine-Live-Pfads
 * durch einen Phasen-Akkumulator, der pro Audio-Render-Quantum arbeitet:
 *   - 16tel-Raster exakt in Samples (kein setTimeout-/Main-Thread-Jitter)
 *   - BPM-Wechsel innerhalb eines Quantums (a-rate) wirken sample-genau
 *   - Swing verzögert ungerade Steps um einen sample-gerundeten Offset
 *   - Gate wird als Metadaten transportiert (Note-Länge folgt in Phase 3/4)
 *
 * Die Klasse enthält KEINE WebAudio-/AudioWorklet-API und ist damit sowohl im
 * AudioWorklet (über v2SinkProcessor) als auch in Node-Tests nutzbar.
 */

export interface V2ScheduledStep {
  /** Step-Index innerhalb des Patterns (0..stepCount-1). */
  step: number;
  /** Absoluter Sample-Frame, an dem der Step ausgelöst wird. */
  frame: number;
  /** Audio-Zeit in Sekunden (frame / sampleRate). */
  time: number;
  swing: number;
  gate: number;
  secondsPerStep: number;
  /** TODO 2.6 I4: absolute 16tel-Position seit Transport-Start (Takt 1 = 0). */
  absStep?: number;
}

/** TODO 2.6 I4: Kapazität der Tempo-Tabelle (= MAX_TEMPO_CHANGES in meter.ts). */
export const V2_TEMPO_TABLE_CAPACITY = 32;

export interface V2SampleClockOptions {
  sampleRate?: number;
  stepCount?: 16 | 32;
  bpm?: number;
  swing?: number;
  gate?: number;
  /** PDC: Step-Frames um diese Sample-Zahl früher feuern (Mastering-Lookahead). */
  pdcCompensationSamples?: number;
}

export class V2SampleClock {
  readonly sampleRate: number;
  readonly pdcCompensationSamples: number;
  stepCount: 16 | 32;
  bpm: number;
  swing: number;
  gate: number;
  playing = false;

  private stepIndex = 0;
  /** Phasen-Akkumulator (0..1) wie im clockProcessor. */
  private phase = 0;

  // TODO 2.6 I4: Tempo-Map als vorallokierte Tabelle (nur Wechsel; davor gilt `bpm`).
  private readonly tempoStart = new Float64Array(V2_TEMPO_TABLE_CAPACITY);
  private readonly tempoBpm = new Float64Array(V2_TEMPO_TABLE_CAPACITY);
  private tempoCount = 0;
  /** Absolute Position des nächsten Steps (Takt 1 = 0). */
  private absNext = 0;
  /** Tempo des laufenden 16tel-Intervalls aus der Map; NaN = `bpm`. */
  private mapBpm = NaN;

  constructor(options: V2SampleClockOptions = {}) {
    this.sampleRate = options.sampleRate ?? 48000;
    this.stepCount = options.stepCount ?? 16;
    this.bpm = options.bpm ?? 120;
    this.swing = options.swing ?? 0;
    this.gate = options.gate ?? 0.9;
    this.pdcCompensationSamples = Math.max(0, Math.round(options.pdcCompensationSamples ?? 0));
  }

  /**
   * TODO 2.6 I1 (Folger): Uhr auf eine absolute 16tel-Position setzen (z. B. 5.25
   * = ein Viertel nach Step 5). Der nächste gefeuerte Step ist `ceil(position)`.
   * Liefert diesen absoluten Step. Allokationsfrei.
   */
  seek(position: number): number {
    const next = Math.ceil(position - 1e-9);
    const remaining = next - position;
    this.stepIndex = ((next % this.stepCount) + this.stepCount) % this.stepCount;
    this.phase = Math.min(1, Math.max(0, 1 - remaining));
    this.absNext = next;
    this.updateMapBpm();
    return next;
  }

  /**
   * TODO 2.6 I4: Tempo-Tabelle setzen (Message-Handler, nicht process()).
   * `starts` = absolute 16tel-Positionen der Wechsel (aufsteigend), `bpms` das
   * jeweilige Tempo. Kopiert in vorallokierte Arrays; `count` 0 = keine Map.
   */
  setTempoTable(starts: ArrayLike<number>, bpms: ArrayLike<number>, count: number): void {
    const n = Math.max(0, Math.min(V2_TEMPO_TABLE_CAPACITY, Math.floor(count), starts.length, bpms.length));
    for (let i = 0; i < n; i++) {
      this.tempoStart[i] = starts[i];
      this.tempoBpm[i] = Math.min(300, Math.max(30, bpms[i]));
    }
    this.tempoCount = n;
    this.updateMapBpm();
  }

  get tempoTableSize(): number { return this.tempoCount; }

  /** Tempo an einer absoluten 16tel-Position (Map, sonst `bpm`). */
  bpmAtPosition(position: number): number {
    let b = this.bpm;
    for (let i = 0; i < this.tempoCount && this.tempoStart[i] <= position; i++) b = this.tempoBpm[i];
    return b;
  }

  /**
   * TODO 2.6 I4: Position nach `frames` Samples ab `position`, exakt über die
   * Tempo-Tabelle integriert (Wechsel an ihren 16tel-Grenzen). Ohne Tabelle
   * bzw. für negative `frames` die bisherige lineare Formel mit dem Tempo an
   * `position`. Allokationsfrei.
   */
  advancePosition(position: number, frames: number): number {
    if (this.tempoCount === 0 || !(frames > 0)) return position + frames / this.samplesPerSixteenth(this.bpmAtPosition(position));
    let pos = position;
    let rest = frames;
    for (;;) {
      let b = this.bpm;
      let next = Infinity;
      for (let i = 0; i < this.tempoCount; i++) {
        if (this.tempoStart[i] <= pos) b = this.tempoBpm[i];
        else { next = this.tempoStart[i]; break; }
      }
      const sps = this.samplesPerSixteenth(b);
      const toNext = (next - pos) * sps;
      if (rest <= toNext) return pos + rest / sps;
      rest -= toNext;
      pos = next;
    }
  }

  private samplesPerSixteenth(bpm: number): number {
    return (this.sampleRate * 60) / Math.min(300, Math.max(30, bpm)) / 4;
  }

  /** Das Intervall vor Step `absNext` beginnt bei `absNext − 1`. */
  private updateMapBpm(): void {
    if (this.tempoCount === 0) { this.mapBpm = NaN; return; }
    const pos = this.absNext - 1 < 0 ? 0 : this.absNext - 1;
    let b = NaN;
    for (let i = 0; i < this.tempoCount && this.tempoStart[i] <= pos; i++) b = this.tempoBpm[i];
    this.mapBpm = b;
  }

  /** Phase (0..1) bis zum nächsten Step – für Drift-Vergleich des Folgers. */
  get phaseValue(): number {
    return this.phase;
  }

  /** Setzt Transport zurück: Step 0, Phase 0. */
  reset(): void {
    this.stepIndex = 0;
    this.phase = 0;
    this.absNext = 0;
    this.updateMapBpm();
  }

  /**
   * Verarbeitet ein Render-Quantum und liefert alle Step-Events, deren
   * Auslösepunkt in [frameStart, frameStart+length) liegt.
   *
   * `bpmParam` kann ein k-rate-Wert (number) oder ein a-rate-Verlauf
   * (Float32Array mit einem Wert pro Sample) sein – wie beim clockProcessor.
   *
   * Hinweis: Der Swing-Versatz kann den `frame` eines ungeraden Steps HINTER
   * das aktuelle Quantum legen. Der Aufrufer muss solche Steps vormerken
   * (V2StepQueue) statt sie zu verwerfen (RT-AUDIT-P0-003).
   *
   * Allokiert pro Aufruf ein Ergebnis-Array (API für Tests/Werkzeuge). Im
   * Audio-Thread `processBlockInto` verwenden.
   */
  processBlock(frameStart: number, length: number, bpmParam?: number | Float32Array): V2ScheduledStep[] {
    const result: V2ScheduledStep[] = [];
    this.processBlockInto(frameStart, length, result, bpmParam);
    return result;
  }

  /**
   * Allokationsfreie Variante von `processBlock` (RT-AUDIT-P0-003): schreibt die
   * Steps in die vorallokierten Objekte von `out` (ab Index 0) und liefert ihre
   * Anzahl. Einträge ab dem Rückgabewert sind veraltet und zu ignorieren.
   *
   * Reicht `out` nicht aus, wird es um ein neues Objekt erweitert (kein Step
   * geht verloren). Das passiert nur bei zu kleiner Kapazität – bei 128er-Blöcken
   * fällt höchstens ein Step pro Block an (≥ 400 Samples pro 16tel bei 300 BPM
   * und 8 kHz), eine Kapazität von wenigen Einträgen genügt also.
   */
  processBlockInto(
    frameStart: number,
    length: number,
    out: V2ScheduledStep[],
    bpmParam?: number | Float32Array,
  ): number {
    if (!this.playing || length <= 0 || !Number.isFinite(frameStart)) return 0;

    const perSample = typeof bpmParam === 'object' && bpmParam.length > 1;
    const bpmArr = perSample ? bpmParam as Float32Array : undefined;
    let count = 0;

    for (let i = 0; i < length; i++) {
      const baseBpm = perSample ? bpmArr![i] : (typeof bpmParam === 'number' ? bpmParam : this.bpm);
      // TODO 2.6 I4: ab einem Map-Wechsel gilt dessen Tempo (vor dem ersten: `bpm`).
      const bpm = Math.min(300, Math.max(30, this.mapBpm === this.mapBpm ? this.mapBpm : baseBpm));
      const samplesPerStep = (this.sampleRate * 60.0) / bpm / 4.0; // 16tel in Samples
      this.phase += 1.0 / samplesPerStep;

      if (this.phase >= 1.0) {
        this.phase -= 1.0;
        const globalIndex = this.stepIndex;
        const step = globalIndex % this.stepCount;
        const isOdd = globalIndex % 2 === 1;
        const secondsPerStep = samplesPerStep / this.sampleRate;
        const swingOffset = isOdd ? secondsPerStep * this.swing * 0.5 : 0;
        // Swing wird sample-gerundet, damit das Event im Audio-Thread an einem
        // echten Sample-Frame liegt (kein sub-sample Main-Thread-Offset).
        const rawFrame = frameStart + i + Math.round(swingOffset * this.sampleRate);
        // PDC: Mastering-Lookahead kompensieren (Step feuert früher, hörbares
        // Ereignis landet nach dem Lookahead wieder auf dem Raster).
        const frame = Math.max(0, rawFrame - this.pdcCompensationSamples);

        if (count >= out.length) {
          // Nur bei zu kleiner Kapazität (siehe Doku oben) – einmalig erweitern.
          out.push({ step: 0, frame: 0, time: 0, swing: 0, gate: 0, secondsPerStep: 0, absStep: 0 });
        }
        const target = out[count];
        target.step = step;
        target.frame = frame;
        target.time = frame / this.sampleRate;
        target.swing = this.swing;
        target.gate = this.gate;
        target.secondsPerStep = secondsPerStep;
        target.absStep = this.absNext;
        count++;
        this.stepIndex = (this.stepIndex + 1) % this.stepCount;
        this.absNext++;
        if (this.tempoCount > 0) this.updateMapBpm();
      }
    }

    return count;
  }
}
