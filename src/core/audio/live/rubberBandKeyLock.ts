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
 *    Verzögerung. Die Abweichung der nächsten Ausgabe von der Deck-Position ist
 *    exakt bekannt (`positionError`) und wird über eine Ratenkorrektur ≤ ±1 %
 *    (Tonhöhe unberührt) zurückgeführt. Ab 30 ms (Scratch) wird neu angesetzt.
 *  - Ein Neustart rechnet rund 4096 Samples Vorlauf. Das passt nicht in einen
 *    Render-Block (gemessen 9 ms bei 48 kHz, 26 ms bei 96 kHz) und wird deshalb
 *    auf die folgenden Blöcke verteilt: bis Rubber Band bereitsteht (≈ 50 ms bei
 *    48 kHz), klingt der WSOLA-Stretcher, dann wird übergeblendet. Start, Sprung
 *    und Umschalten bleiben damit verzögerungsfrei und ohne Lastspitze.
 *  - Loop gesetzt/gelöst: Was vorausgelesen, aber nicht mehr gültig ist, wird
 *    verworfen und ebenso überbrückt.
 *
 * Allokationsfrei im Render-Pfad: WASM-Puffer und JS-Ring entstehen im
 * Konstruktor. Nur wenn der WASM-Speicher wächst (nicht im Echtzeit-Prozess von
 * Rubber Band, nur bei `rb_new`), werden die Ansichten einmal neu angelegt.
 */
import { KeyLockStretcher, readKeyLockSource, type KeyLockSource } from './keyLockStretcher';

/** Rubber-Band-Optionen: RealTime | ThreadingNever | ChannelsTogether | EngineFiner (R3). */
export const RUBBER_BAND_KEY_LOCK_OPTIONS = 0x00000001 | 0x00010000 | 0x10000000 | 0x20000000;
/** Größter Prozess-Block an Rubber Band (Eingangssamples). */
const CHUNK = 512;
/** Ausgabe-Ring (Samples je Kanal). */
const RING = 4096;
/** Positionsregelung: Zeitkonstante (s), größte Tempo-Korrektur, Grenze für Neuansetzen (s). */
const CORRECTION_SEC = 0.25;
const MAX_CORRECTION = 0.01;
const RESYNC_SEC = 0.03;
/** Überblendung WSOLA ↔ Rubber Band (Samples). */
const BRIDGE_XFADE = 256;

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
  /** Seit dem Ansetzen eingespeiste (ohne Vorlauf) und abgespielte Quellsamples. */
  private fed = 0;
  private elapsed = 0;
  /** Vorlauf läuft noch; bis dahin klingt `bridge`. */
  private priming = false;
  private untilStep = 0;
  private readonly stepEvery: number;
  private readonly bridge = new KeyLockStretcher();
  /** Anteil von Rubber Band 0..1 (Rest: `bridge`). */
  private mix = 0;
  /** Ausklang der alten Ausgabe beim Neuansetzen. */
  private readonly tailL = new Float32Array(BRIDGE_XFADE);
  private readonly tailR = new Float32Array(BRIDGE_XFADE);
  private tailLeft = 0;
  private tailMix = 0;
  /** Loop-Grenzen, mit denen vorausgelesen wurde (Ende = Infinity ohne Loop). */
  private loopStart = 0;
  private loopEnd = Infinity;
  private lastTimeline = 0;
  private disposed = false;
  private readonly ctxRate: number;
  /** Verarbeitungslatenz von Rubber Band (Ausgabesamples), per Vorauslesen ausgeglichen. */
  readonly latency: number;
  outLValue = 0;
  outRValue = 0;

  constructor(rb: RubberBandExports, ctxSampleRate: number) {
    this.rb = rb;
    this.ctxRate = ctxSampleRate;
    // Ein Rechenschritt liefert rund 256 Samples: bis 48 kHz einer je 128er-Block; darüber
    // reicht das Blockbudget dafür nicht, der Vorlauf dauert dann entsprechend länger.
    this.stepEvery = ctxSampleRate > 64000 ? 192 : 128;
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
      if (this.feedPos >= this.loopEnd) {
        this.feedPos = this.loopStart + ((this.feedPos - this.loopStart) % (this.loopEnd - this.loopStart));
      }
    }
    this.fed += n * pitchAdvance;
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

  /** Neustart an `timeline` (Sprung/Start): ab sofort klingt die Brücke, Rubber Band rechnet vor. */
  reset(src: KeyLockSource, timeline: number, pitchAdvance: number, rate: number): void {
    this.tailLeft = 0;
    this.bridge.reset(timeline, pitchAdvance);
    this.align(src, timeline, pitchAdvance, rate);
  }

  /** Setzt Rubber Band an `timeline` neu an; der Vorlauf folgt schrittweise in `tick`. */
  private align(src: KeyLockSource, timeline: number, pitchAdvance: number, rate: number): void {
    const rb = this.rb;
    rb.rb_reset(this.st);
    this.ratio = 1 / rate;
    rb.rb_set_time_ratio(this.st, this.ratio);
    this.ringHead = 0;
    this.ringCount = 0;
    this.mix = 0;
    this.priming = true;
    this.untilStep = this.stepEvery;
    this.takeLoop(src);
    const pad = rb.rb_get_preferred_start_pad(this.st);
    this.discard = rb.rb_get_start_delay(this.st);
    this.feedPos = timeline - pad * pitchAdvance;
    this.fed = -pad * pitchAdvance;
    this.elapsed = 0;
    // Bis ein Sample vor dem ersten Rechenschritt puffert Rubber Band nur.
    let left = rb.rb_get_samples_required(this.st) - 1;
    while (left > 0) {
      const n = Math.min(CHUNK, left);
      this.feed(src, n, pitchAdvance);
      left -= n;
    }
  }

  /** Setzt mitten im Lauf neu an und blendet die bisherige Ausgabe aus. */
  private resync(src: KeyLockSource, timeline: number, advance: number, pitchAdvance: number): void {
    if (this.mix > 0) {
      if (this.ringCount < BRIDGE_XFADE) this.step(src, advance / pitchAdvance, pitchAdvance);
      this.tailLeft = Math.min(BRIDGE_XFADE, this.ringCount);
      this.tailMix = this.mix;
      for (let i = 0; i < this.tailLeft; i++) {
        const r = (this.ringHead + i) % RING;
        this.tailL[BRIDGE_XFADE - this.tailLeft + i] = this.ringL[r];
        this.tailR[BRIDGE_XFADE - this.tailLeft + i] = this.ringR[r];
      }
      if (this.mix >= 1) this.bridge.reset(timeline, pitchAdvance);
    }
    this.align(src, timeline, pitchAdvance, advance / pitchAdvance);
  }

  private takeLoop(src: KeyLockSource): void {
    const region = src.loopEnd > src.loopStart;
    this.loopStart = src.loop && region ? src.loopStart : 0;
    this.loopEnd = src.loop ? (region ? src.loopEnd : src.left.length) : Infinity;
  }

  /** Loop geändert: gilt das schon Vorausgelesene noch? Übernimmt die neuen Grenzen. */
  private loopChangeInvalidates(src: KeyLockSource, timeline: number, advance: number): boolean {
    const front = timeline + this.fed - this.elapsed;
    const oldEnd = this.loopEnd;
    this.takeLoop(src);
    return front >= oldEnd || front >= this.loopEnd || Math.abs(timeline - this.lastTimeline - advance) > 1;
  }

  /** Ein Ausgabesample (Schnittstelle wie `KeyLockStretcher.tick`). */
  tick(src: KeyLockSource, timeline: number, advance: number, pitchAdvance: number): void {
    const end = src.loop ? (src.loopEnd > src.loopStart ? src.loopEnd : src.left.length) : Infinity;
    if (end !== this.loopEnd || (src.loop && src.loopEnd > src.loopStart && src.loopStart !== this.loopStart)) {
      if (this.loopChangeInvalidates(src, timeline, advance)) this.resync(src, timeline, advance, pitchAdvance);
    }
    this.lastTimeline = timeline;
    const rate = advance / pitchAdvance;
    if (!this.priming && this.ringCount === 0) {
      if (Math.abs(this.positionError(rate, pitchAdvance)) > RESYNC_SEC * this.ctxRate * pitchAdvance) {
        this.resync(src, timeline, advance, pitchAdvance);
      } else {
        for (let guard = 0; guard < 64 && this.ringCount === 0; guard++) this.step(src, rate, pitchAdvance);
      }
    }
    let l = 0;
    let r = 0;
    if (this.mix < 1 || this.tailLeft > 0) {
      this.bridge.tick(src, timeline, advance, pitchAdvance);
      l = this.bridge.outL;
      r = this.bridge.outR;
      if (this.tailLeft > 0) {
        const i = BRIDGE_XFADE - this.tailLeft;
        const m = (this.tailMix * this.tailLeft) / BRIDGE_XFADE;
        l += (this.tailL[i] - l) * m;
        r += (this.tailR[i] - r) * m;
        this.tailLeft--;
      }
    }
    if (this.priming) {
      // Dieses Sample spielt die Brücke: Rubber Band überspringt es.
      this.discard++;
      if (--this.untilStep <= 0) {
        this.untilStep = this.stepEvery;
        this.step(src, rate, pitchAdvance);
        this.priming = this.ringCount === 0;
      }
    } else if (this.ringCount > 0) {
      this.mix = Math.min(1, this.mix + 1 / BRIDGE_XFADE);
      l += (this.ringL[this.ringHead] - l) * this.mix;
      r += (this.ringR[this.ringHead] - r) * this.mix;
      this.ringHead = (this.ringHead + 1) % RING;
      this.ringCount--;
    }
    this.elapsed += advance;
    this.outLValue = l;
    this.outRValue = r;
  }

  /**
   * Abweichung (Quellsamples) der nächsten berechneten Ausgabe von der Stelle,
   * an der das Deck beim Erklingen steht. Der nächste Analyserahmen liegt um
   * `latency` hinter der Einspeisung und erklingt `latency` Samples nach dem
   * letzten schon ausgegebenen.
   */
  private positionError(rate: number, pitchAdvance: number): number {
    const front = this.fed + this.rb.rb_get_samples_required(this.st) * pitchAdvance;
    return front - this.latency * pitchAdvance - this.elapsed - (this.latency + this.ringCount - this.discard) * rate * pitchAdvance;
  }

  /** Ein Rechenschritt von Rubber Band mit nachgeführtem Zeitverhältnis. */
  private step(src: KeyLockSource, rate: number, pitchAdvance: number): void {
    const corr = -this.positionError(rate, pitchAdvance) / (CORRECTION_SEC * this.ctxRate * pitchAdvance * rate);
    const ratio = 1 / (rate * (1 + Math.max(-MAX_CORRECTION, Math.min(MAX_CORRECTION, corr))));
    if (Math.abs(ratio - this.ratio) > 1e-6) {
      this.ratio = ratio;
      this.rb.rb_set_time_ratio(this.st, ratio);
    }
    const req = this.rb.rb_get_samples_required(this.st);
    this.feed(src, Math.max(1, Math.min(CHUNK, req)), pitchAdvance);
    this.drain();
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
