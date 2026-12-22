/**
 * F2 Key Lock mit Rubber Band (Betreiber 2026-12-16; GPL-2.0-or-later, zulässig
 * nach AGENTS 1.4, Eintrag in `docs/LICENSE_EXTERNAL_RESOURCES.md`).
 *
 * Quelle: npm `rubberband-wasm@3.3.0` (Rubber Band Library 3.3.0, Emscripten,
 * STANDALONE_WASM). Der Main-Thread lädt die Rohdaten und schickt sie an
 * den v2SinkProcessor; dort werden sie im Port-Handler (nie in `process()`)
 * übersetzt und instanziiert (ein fertiges `WebAssembly.Module` ist in Chromium
 * im Worklet nicht lesbar). Ohne Modul bleibt der WSOLA-Stretcher (`keyLockStretcher.ts`)
 * der Rückfall.
 *
 * Betrieb: Echtzeitmodus, R3 („Finer“), ohne Threads, Kanäle gemeinsam.
 * Eingang = Quelle nur abtastratenumgesetzt (Hermite, `pitchAdvance`), Zeit-
 * verhältnis = 1/rate, Tonhöhe 1.
 *
 * Latenz (AGENTS 1.3, ehrlich): R3 hat bei 48 kHz eine Verarbeitungslatenz von
 * `rb_get_latency()` = 2048 Ausgabesamples (≈ 42,7 ms; bei 96 kHz 4096 = 42,7 ms).
 * Weil die Quelle vollständig geladen ist, wird diese Latenz NICHT in den
 * Signalweg gelegt, sondern durch Vorauslesen aus der Datei ausgeglichen: beim
 * (Neu-)Start wird ab `timeline − startPad` eingespeist und die ersten
 * `startDelay` Ausgabesamples verworfen. Die gehörte Position ist danach gleich
 * der angezeigten Deck-Position; dem PDC ist nichts hinzuzufügen
 * (`KEY_LOCK_STRETCH_LATENCY_SAMPLES` bleibt 0). Was bleibt:
 *  - Ratenänderungen (Pitch-Fader, Jog) wirken mit `latency` Ausgabesamples
 *    Verzögerung; die dabei entstehende Positionsabweichung wird über eine
 *    langsame Ratenkorrektur (≤ ±0,2 % ≈ ±3,5 Cent Tempo, Tonhöhe unberührt)
 *    zurückgeführt, Sprünge/Starts setzen exakt neu an.
 *  - Der Neustart kostet einmalig eine Vorlauf-Rechnung (`startPad` +
 *    `startDelay` Samples) im Block des Starts.
 *
 * Allokationsfrei im Render-Pfad: WASM-Puffer und JS-Ring entstehen im
 * Konstruktor. Nur wenn der WASM-Speicher wächst (nicht im Echtzeit-Prozess von
 * Rubber Band, nur bei `rb_new`), werden die Ansichten einmal neu angelegt.
 */
import { readKeyLockSource, type KeyLockSource } from './keyLockStretcher';

/** Rubber-Band-Optionen: RealTime | ThreadingNever | ChannelsTogether | EngineFiner (R3). */
export const RUBBER_BAND_KEY_LOCK_OPTIONS = 0x00000001 | 0x00010000 | 0x10000000 | 0x20000000;
/** Größter Prozess-Block an Rubber Band (Eingangssamples). */
const CHUNK = 512;
/** Ausgabe-Ring (Samples je Kanal). */
const RING = 4096;
/** Positionsregelung: Totzone und maximale Tempo-Korrektur. */
const DRIFT_DEADBAND = 256;
const MAX_CORRECTION = 0.002;

export interface RubberBandExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  wasm_malloc(size: number): number;
  wasm_free(ptr: number): void;
  rb_new(sampleRate: number, channels: number, options: number, timeRatio: number, pitchScale: number): number;
  rb_delete(state: number): void;
  rb_reset(state: number): void;
  rb_set_time_ratio(state: number, ratio: number): void;
  rb_get_preferred_start_pad(state: number): number;
  rb_get_start_delay(state: number): number;
  rb_get_latency(state: number): number;
  rb_get_samples_required(state: number): number;
  rb_set_max_process_size(state: number, samples: number): void;
  rb_process(state: number, input: number, samples: number, final: number): void;
  rb_available(state: number): number;
  rb_retrieve(state: number, output: number, samples: number): number;
}

/**
 * Instanziiert das kompilierte Rubber-Band-Modul. Nur außerhalb von
 * `process()` aufrufen (Port-Handler/Initialisierung).
 */
export async function instantiateRubberBand(module: WebAssembly.Module): Promise<RubberBandExports> {
  const nosys = (): number => 52;
  const instance = await WebAssembly.instantiate(module, {
    env: { emscripten_notify_memory_growth: () => undefined },
    wasi_snapshot_preview1: {
      proc_exit: nosys, fd_read: nosys, fd_write: () => 0, fd_seek: nosys, fd_close: nosys,
      environ_sizes_get: nosys, environ_get: nosys, clock_time_get: nosys,
    },
  });
  const exports = instance.exports as unknown as RubberBandExports;
  exports._initialize?.();
  return exports;
}

export class RubberBandKeyLock {
  private readonly rb: RubberBandExports;
  private readonly st: number;
  private readonly inPtrs: number;
  private readonly inL: number;
  private readonly inR: number;
  private readonly outPtrs: number;
  private readonly outL: number;
  private readonly outR: number;
  private heap: Float32Array;
  private readonly ringL = new Float32Array(RING);
  private readonly ringR = new Float32Array(RING);
  private ringHead = 0;
  private ringCount = 0;
  private discard = 0;
  private feedPos = 0;
  private ratio = 1;
  /** Zeitachsen-Vorlauf der Einspeisung direkt nach dem Ausrichten (Quellsamples). */
  private lead0 = 0;
  private aligned = false;
  private drift = 0;
  private disposed = false;
  private readonly ctxRate: number;
  /** Verarbeitungslatenz von Rubber Band (Ausgabesamples), per Vorauslesen ausgeglichen. */
  readonly latency: number;
  outLValue = 0;
  outRValue = 0;

  constructor(rb: RubberBandExports, ctxSampleRate: number) {
    this.rb = rb;
    this.ctxRate = ctxSampleRate;
    this.st = rb.rb_new(ctxSampleRate, 2, RUBBER_BAND_KEY_LOCK_OPTIONS, 1, 1);
    rb.rb_set_max_process_size(this.st, CHUNK);
    this.inPtrs = rb.wasm_malloc(8);
    this.inL = rb.wasm_malloc(CHUNK * 4);
    this.inR = rb.wasm_malloc(CHUNK * 4);
    this.outPtrs = rb.wasm_malloc(8);
    this.outL = rb.wasm_malloc(CHUNK * 4);
    this.outR = rb.wasm_malloc(CHUNK * 4);
    const u32 = new Uint32Array(rb.memory.buffer);
    u32[this.inPtrs >> 2] = this.inL;
    u32[(this.inPtrs >> 2) + 1] = this.inR;
    u32[this.outPtrs >> 2] = this.outL;
    u32[(this.outPtrs >> 2) + 1] = this.outR;
    this.heap = new Float32Array(rb.memory.buffer);
    this.latency = rb.rb_get_latency(this.st);
  }

  private view(): Float32Array {
    if (this.heap.buffer !== this.rb.memory.buffer) this.heap = new Float32Array(this.rb.memory.buffer);
    return this.heap;
  }

  /** Speist `n` Eingangssamples ab `feedPos` ein. */
  private feed(src: KeyLockSource, n: number, pitchAdvance: number): void {
    const h = this.view();
    const l0 = this.inL >> 2;
    const r0 = this.inR >> 2;
    const right = src.right;
    for (let i = 0; i < n; i++) {
      const s = readKeyLockSource(src.left, this.feedPos, src);
      h[l0 + i] = s;
      h[r0 + i] = right ? readKeyLockSource(right, this.feedPos, src) : s;
      this.feedPos += pitchAdvance;
    }
    this.rb.rb_process(this.st, this.inPtrs, n, 0);
  }

  /** Holt verfügbare Ausgabe in den Ring (verworfene Startverzögerung zuerst). */
  private drain(): void {
    for (;;) {
      const avail = this.rb.rb_available(this.st);
      if (avail <= 0) return;
      const room = this.discard > 0 ? CHUNK : Math.min(CHUNK, RING - this.ringCount);
      if (room <= 0) return;
      const got = this.rb.rb_retrieve(this.st, this.outPtrs, Math.min(avail, room));
      if (got <= 0) return;
      let k = 0;
      if (this.discard > 0) {
        k = Math.min(got, this.discard);
        this.discard -= k;
      }
      const h = this.view();
      const l0 = this.outL >> 2;
      const r0 = this.outR >> 2;
      for (; k < got; k++) {
        const w = (this.ringHead + this.ringCount) % RING;
        this.ringL[w] = h[l0 + k];
        this.ringR[w] = h[r0 + k];
        this.ringCount++;
      }
    }
  }

  /** Neustart an `timeline` mit Vorauslesen (Latenzausgleich, siehe Kopf). */
  reset(src: KeyLockSource, timeline: number, pitchAdvance: number, rate: number): void {
    const rb = this.rb;
    rb.rb_reset(this.st);
    this.ratio = 1 / rate;
    rb.rb_set_time_ratio(this.st, this.ratio);
    this.ringHead = 0;
    this.ringCount = 0;
    this.drift = 0;
    this.aligned = false;
    const pad = rb.rb_get_preferred_start_pad(this.st);
    this.discard = rb.rb_get_start_delay(this.st);
    this.feedPos = timeline - pad * pitchAdvance;
    let left = pad;
    while (left > 0) {
      const n = Math.min(CHUNK, left);
      this.feed(src, n, pitchAdvance);
      left -= n;
    }
    this.drain();
  }

  /** Ein Ausgabesample (Schnittstelle wie `KeyLockStretcher.tick`). */
  tick(src: KeyLockSource, timeline: number, advance: number, pitchAdvance: number): void {
    if (this.ringCount === 0) this.refill(src, timeline, advance, pitchAdvance);
    if (this.ringCount === 0) {
      this.outLValue = 0;
      this.outRValue = 0;
      return;
    }
    this.outLValue = this.ringL[this.ringHead];
    this.outRValue = this.ringR[this.ringHead];
    this.ringHead = (this.ringHead + 1) % RING;
    this.ringCount--;
  }

  private refill(src: KeyLockSource, timeline: number, advance: number, pitchAdvance: number): void {
    const rate = advance / pitchAdvance;
    if (!this.aligned && this.discard === 0) {
      this.lead0 = this.feedPos - timeline;
      this.aligned = true;
    }
    if (this.aligned) {
      // Positionsregelung: Einspeisevorlauf gegenüber dem Ausrichtzeitpunkt (geglättet).
      this.drift += 0.05 * (this.feedPos - timeline - this.lead0 - this.drift);
    }
    const excess = Math.abs(this.drift) > DRIFT_DEADBAND ? this.drift - Math.sign(this.drift) * DRIFT_DEADBAND : 0;
    const corr = Math.max(-MAX_CORRECTION, Math.min(MAX_CORRECTION, -excess / (pitchAdvance * this.ctxRate)));
    const ratio = 1 / (rate * (1 + corr));
    if (Math.abs(ratio - this.ratio) > 1e-9) {
      this.ratio = ratio;
      this.rb.rb_set_time_ratio(this.st, ratio);
    }
    for (let guard = 0; guard < 64 && this.ringCount < 128; guard++) {
      const req = this.rb.rb_get_samples_required(this.st);
      this.feed(src, req > 0 ? Math.min(CHUNK, req) : 128, pitchAdvance);
      this.drain();
    }
  }

  /** Idempotent: gibt Rubber-Band-Zustand und WASM-Puffer frei. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const rb = this.rb;
    rb.rb_delete(this.st);
    rb.wasm_free(this.inPtrs);
    rb.wasm_free(this.inL);
    rb.wasm_free(this.inR);
    rb.wasm_free(this.outPtrs);
    rb.wasm_free(this.outL);
    rb.wasm_free(this.outR);
  }
}
