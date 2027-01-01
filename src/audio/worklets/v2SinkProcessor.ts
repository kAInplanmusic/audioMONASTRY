import { FrameMark } from '../../core/audio/live/frameMark';
import { BackendMainSourceRing } from '../../core/audio/backendMainSourceTap';
import { StemCaptureRing } from '../../core/capture/stemCaptureRing';
/**
 * audioMONASTRY · v2SinkProcessor
 * ================================
 * AudioWorklet-Processor des V2-Live-Output-Sinks (Phase 1 + Phase 2).
 *
 * Phase 1: hostet eine `V2SinkEngine` (inkl. `V2StudioGraph`) direkt im
 * AudioWorklet-Thread. Jeder `process()`-Aufruf rendert genau einen Block
 * durch den V2-Graph und schreibt das Ergebnis auf die AudioWorklet-Outputs.
 *
 * Phase 2: zusätzlich läuft hier der sample-genaue `V2SampleClock`-Scheduler.
 * Aktive Steps aus den übergebenen Patterns werden als Step-Bursts exakt an
 * ihrem Sample-Frame in den V2-Graph eingespeist – kein setInterval-Jitter.
 *
 * RT-AUDIT-P0-003: Steps laufen über eine vorallokierte Queue mit absoluten
 * Frames (`V2StepQueue`). Swing-verzögerte Steps, deren Frame hinter dem
 * aktuellen Block liegt, werden vorgemerkt und im richtigen Block gefeuert
 * (vorher verworfen). Die `step`-Meldung an den Main-Thread geht erst beim
 * tatsächlichen Feuern raus.
 *
 * IDEA-2026-10-07-A-F1: Beim ersten Step nach `transport playing:true` (Step 0
 * = Taktanfang) meldet der Prozessor EINMAL
 *   { type: 'transport-started', frame, time, epoch }
 * mit dem hörbaren Frame (inkl. PDC-Lookahead wie bei `step`). Der Main-Thread
 * richtet das Capture-Raster daran aus (statt `ctx.currentTime` beim Post).
 * Die Meldung nutzt ein vorallokiertes Objekt (kein Literal im Render-Pfad).
 *
 * AUDIO-2026-11-06-002: Jede `step`- und `transport-started`-Meldung trägt die
 * Transportepoch des Laufs (`epoch`), die mit `transport` hereinkommt. Der Sink
 * verwirft damit Meldungen eines bereits gestoppten Laufs (Stop+Start in
 * schneller Folge); die UI-/Clock-Impulse stammen so nie aus einem alten Lauf.
 *
 * Steuerung über Port-Nachrichten (V2SinkMessage):
 *   { type: 'test-tone',  active, freq?, amplitude? }
 *   { type: 'gain-db',    channel, db }
 *   { type: 'channel-filter', channel, value }   (DJ-Kanalfilter -1..1, 0 = Bypass)
 *   { type: 'channel-eq', channel, low, mid, high } (DJ-Kanal-EQ in dB, 0 = Bypass)
 *   { type: 'channel-send', channel, value }     (Pult-Send 0..1, post-fader → FX-Bus)
 *   { type: 'send-macro', value }                (Makro 2, skaliert nur Pult-Sends)
 *   { type: 'send-effect', active, wet, feedback, rate, depth, bits, sampleReduction }
 *   { type: 'pan',        channel, pan }
 *   { type: 'master-gain', value }
 *   { type: 'transport',  playing, bpm?, swing?, gate?, stepCount?, transportEpoch? }
 *   { type: 'pattern',    channel, steps }
 *   { type: 'sample-load',   id, left, right?, sourceRate }   (Transfer, RT-AUDIT-P1-010)
 *   { type: 'sample-assign', channel, id }
 *   { type: 'sample-unload', id }
 *   { type: 'sfz-regions',   channel, regions, sources }      (Regionen fertig geparst)
 *
 * RT-AUDIT-P1-010: Große Daten kommen nur per Transfer (kein strukturiertes
 * Klonen der Sample-Arrays im Audio-Thread), Samples liegen in einem Pool mit
 * IDs (`samplePool`, nur im Message-Handler verändert, nie in `renderBlock`),
 * und SFZ-Text wird im Main-Thread geparst.
 *
 * RT-AUDIT-P1-010 (Schritt 2): Mit `crossOriginIsolated` kommen gain-db, pan,
 * mute, master-gain, synth-trigger und sample-trigger über einen lock-freien
 * SPSC-Ring im SharedArrayBuffer (`controlRing.ts`, einmalig per
 * `{ type: 'control-ring', ring }` angebunden). `renderBlock` leert ihn am
 * Blockanfang allokationsfrei; jeder Port-Handler leert vorher die älteren
 * Datensätze (Gesamtreihenfolge Ring ↔ Port bleibt erhalten).
 */
import { V2SinkEngine } from '../../core/audio/live/V2SinkEngine';
import { instantiateRubberBand } from '../../core/audio/live/rubberBandKeyLock';
import {SpatialPcmTransport,type SpatialPcmShared} from '../../core/spatial/v2/spatialPcmTransport';
import type { V2SampleTriggerOptions, V2SinkMessage } from '../../core/audio/live/V2SinkEngine';
import { V2SampleClock, type V2ScheduledStep } from '../../core/audio/live/V2SampleClock';
import { COUNT_IN_EVENT_DONE, COUNT_IN_EVENT_NONE } from '../../core/audio/live/V2Metronome';
import { V2StepQueue, V2_STEP_QUEUE_CAPACITY } from '../../core/audio/live/V2StepQueue';
import { DRUM_PATTERN_ROLES, V2_CHANNELS, type V2Channel } from '../../core/audio/V2StudioGraph';
// RT-AUDIT-P1-010: nur die parserfreie Bank – kein SFZ-Text-Parser im Audio-Thread.
import { SyntiBank } from '../../core/instrument/synti/syntiBank';
import type { DrumPattern } from '../../core/sampler/drumSequence';
import { SfzVoiceBankCore, type SfzSourceMap } from '../../core/instrument/sfzVoiceBankCore';
import { V2RenderFaultGuard } from '../../core/audio/live/V2RenderFaultGuard';
import { watchdogReasonName, PROCESSOR_WATCHDOG_PLUGINS, type WatchdogReason } from '../../core/audio/live/workletWatchdog';
import {
  CONTROL_FIELD,
  CONTROL_OP,
  CONTROL_RECORD_WORDS,
  ControlRing,
  portSeqReached,
} from '../../core/audio/live/controlRing';
import { V2Meters, METER_LAYOUT, createMeterBuffer, isSharedBuffer, isWorkletUnderrun, type MeterBuffer } from '../../core/audio/live/V2Meters';

const DEFAULT_STEP_VELOCITY = 0.8;
/** Kapazität der vorallokierten Clock-Ausgabe pro Block (128er-Block: max. 1 Step). */
const CLOCK_OUT_CAPACITY = 8;

function emptyPattern(length: 16 | 32): boolean[] {
  return Array.from({ length }, () => false);
}

/**
 * RT-AUDIT-P0-002: SFZ-Bänke je Kanal mit Map-kompatiblem `get`/`set`, intern
 * als parallele Arrays. `process()` iteriert per Index – vorher lief dort ein
 * `for…of` über die Map (Iterator + `[key, value]`-Tupel pro Block).
 */
class SfzBankRegistry {
  readonly channels: V2Channel[] = [];
  readonly banks: SfzVoiceBankCore[] = [];

  get(channel: V2Channel): SfzVoiceBankCore | undefined {
    const i = this.channels.indexOf(channel);
    return i < 0 ? undefined : this.banks[i];
  }

  set(channel: V2Channel, bank: SfzVoiceBankCore): this {
    const i = this.channels.indexOf(channel);
    if (i < 0) {
      this.channels.push(channel);
      this.banks.push(bank);
    } else {
      this.banks[i] = bank;
    }
    return this;
  }
}

/** RT-AUDIT-P1-010: ein per Transfer geladenes Sample im Pool des Prozessors. */
interface PooledSample {
  left: Float32Array;
  right: Float32Array | null;
  sourceRate: number;
}

class V2SinkProcessor extends AudioWorkletProcessor {
  private backendSourceRing: BackendMainSourceRing | null = null;
  /** TODO J5: kanalgetrennter Stem-Abgriff nach dem Kanalzug (nur wenn scharf). */
  private stemCaptureRing: StemCaptureRing | null = null;
  private readonly engine = new V2SinkEngine(sampleRate, 128);
  private spatialTransport:SpatialPcmTransport|null=null;
  private readonly clock = new V2SampleClock({ sampleRate, stepCount: 16, bpm: 120, swing: 0, gate: 0.9 });
  /** syntisamplerMONK: entsteht mit der ersten Nachricht des Plugins. */
  private synti: SyntiBank | null = null;
  private syntiBlock: Float32Array[] = [];
  private syntiHasPattern = false;
  private readonly syntiStepMsg = { type: 'synti-step', absStep: 0 };
  /** drumsamplerMONK: Muster des Halters, Klänge aus `samplePool`. */
  private drums: DrumPattern | null = null;
  private drumChannel: V2Channel = 'channel3';
  private readonly drumStepMsg = { type: 'drum-step', absStep: 0 };
  /** Step des Folgers (nur Anzeige und Muster im UI-Thread, kein eigener Transport). */
  private readonly followStepMsg = { type: 'step', follow: true, step: 0, frame: 0, time: 0, secondsPerStep: 0, triggered: 0, absStep: 0, epoch: 0 };
  /**
   * Folger mit eigener Quelle: seine Muster laufen auf der echten gemeinsamen Uhr, nicht auf der um die
   * Main-Verzögerung nachgestellten Klick-Uhr – das Backend legt alle Quellen nach Serverzeit übereinander.
   */
  private readonly sourceClock = new V2SampleClock({ sampleRate, stepCount: 16, bpm: 120, swing: 0, gate: 0.9 });
  private sourcePosition = NaN;
  private sourceNextAbs = 0;
  /** Quellkanäle dieses Geräts: nur deren Muster spielt ein Folger (der Rest klingt beim jeweiligen Halter). */
  private ownSources: ReadonlySet<V2Channel> = new Set();
  private readonly patterns = new Map<V2Channel, boolean[]>(V2_CHANNELS.map((c) => [c, emptyPattern(16)]));
  private readonly sfzBanks = new SfzBankRegistry();
  /**
   * RT-AUDIT-P1-010: Sample-Pool (id → Sample) und Kanal-Zuordnung. Beide
   * werden ausschließlich im Message-Handler verändert, nie in `renderBlock`;
   * der Render-Pfad liest nur die Referenzen, die `engine.setSampleBuffer`
   * beim Zuordnen ablegt.
   */
  private readonly samplePool = new Map<string, PooledSample>();
  private readonly channelSampleIds = new Map<V2Channel, string>();
  /** RT-AUDIT-P0-002: wiederverwendeter Render-Kontext (vorher Objekt-Literal pro Block). */
  private readonly renderCtx = { sampleRate, bufferSize: 128, quantum: 128 / sampleRate, currentTime: 0 };
  /**
   * RT-AUDIT-P0-003: Steps mit absolutem Frame vormerken statt verwerfen.
   * Swing legt ungerade Steps hinter das aktuelle Quantum; sie feuern jetzt
   * genau in dem Block, in den ihr Frame fällt. Alles vorallokiert.
   */
  private readonly stepQueue = new V2StepQueue(V2_STEP_QUEUE_CAPACITY);
  private readonly clockOut: V2ScheduledStep[] = Array.from({ length: CLOCK_OUT_CAPACITY }, () => ({
    step: 0, frame: 0, time: 0, swing: 0, gate: 0, secondsPerStep: 0, absStep: 0,
  }));
  private readonly firedStart = new Int32Array(V2_STEP_QUEUE_CAPACITY);
  private readonly firedStep = new Int32Array(V2_STEP_QUEUE_CAPACITY);
  private readonly firedFrame = new Float64Array(V2_STEP_QUEUE_CAPACITY);
  private readonly firedSps = new Float64Array(V2_STEP_QUEUE_CAPACITY);
  /** TODO 2.6 I4: absolute 16tel-Position je gefeuertem Step (Taktart-Map im Metronom). */
  private readonly firedAbs = new Float64Array(V2_STEP_QUEUE_CAPACITY);
  /** Wiederverwendete Optionen für Step-getriggerte Samples (kein Objekt-Literal pro Step). */
  private readonly stepSampleOptions: V2SampleTriggerOptions = { loop: false, rate: 1, offset: 0, startSample: 0 };
  /** Letzter `currentFrame` (Zeitsprung rückwärts → Queue leeren). */
  private lastQueueFrame = -1;
  /**
   * IDEA-2026-10-07-A-F1: Transport gestartet, erster Step (Step 0) noch nicht
   * gefeuert. Beim Feuern geht genau eine `transport-started`-Meldung raus.
   */
  private transportStartPending = false;
  /**
   * TODO 2.6 I1: Nur-Lese-Folger der gemeinsamen Master-Clock (Nicht-Halter).
   * Treibt ausschließlich Metronom/Count-in; keine Pattern, keine Step-Meldungen.
   */
  private follower = false;
  private followPending = false;
  private followPosition = 0;
  private followFrame = 0;
  private followNextAbs = 0;
  /**
   * AUDIO-2026-11-06-002: Transportepoch des laufenden Starts (`transport`
   * playing:true). Der Sink zaehlt sie hoch und schickt sie mit; sie kommt in
   * `step` und `transport-started` zurueck, damit der Main-Thread Meldungen
   * eines bereits gestoppten Laufs verwerfen kann. 0 = noch kein Start.
   */
  private transportEpoch = 0;
  /** Vorallokierte Meldung (Felder werden überschrieben, kein Literal pro Block). */
  private readonly transportStartedMsg = { type: 'transport-started' as const, frame: 0, time: 0, epoch: 0 };
  /** TODO 2.6 I2: vorallokierte Count-in-Meldung (state: beat | done | cancelled | no-transport). */
  private readonly countInMsg: { type: 'count-in'; state: 'beat' | 'done' | 'cancelled' | 'no-transport'; remaining: number; beatsPerBar: number; frame: number; time: number; epoch: number } = {
    type: 'count-in', state: 'beat', remaining: 0, beatsPerBar: 4, frame: 0, time: 0, epoch: 0,
  };
  /** TODO J2: Punch-out-Marke (hörbarer Frame) + vorallokierte Meldung. */
  private readonly frameMark = new FrameMark();
  private readonly frameMarkMsg = { type: 'frame-mark' as const, frame: 0, reached: 0 };
  /**
   * RT-AUDIT-P0-004-F1: Mastering-Lookahead (PDC) in Samples. Die Master-Kette
   * verzögert das hörbare Signal real um diesen Betrag – Step-Meldungen an den
   * Main-Thread werden deshalb um genau diesen Wert vorgezogen gestempelt
   * (Variante A: Audio-Zeitachse bleibt unverändert).
   * DSP-P1-OVS-001: nicht mehr konstruktor-konstant – läuft der DSP-Saettiger
   * oversampled, kommt dessen Zusatzlatenz dazu. Gelesen je gefeuertem Step
   * (reiner Getter, keine Allokation).
   */
  private get pdcLookaheadSamples(): number {
    return this.engine.studio.mainLatencySamples;
  }

  /** Pre-allocated buffer pool (RT-AUDIT-P0-012).
   * Pool sizes are powers of 2 starting from minBlockSize up to maxBlockSize.
   * Each pool entry holds N buffers for N blocks of that size. */
  private readonly bufferPool: Map<number, Float32Array[]> = new Map();

  private getPool(length: number): Float32Array {
    // Round up to next power of 2 for pool efficiency
    const poolKey = Math.pow(2, Math.ceil(Math.log2(length)));
    let pool = this.bufferPool.get(poolKey);
    if (!pool || pool.length === 0) {
      // Create a new pool with 4 buffers
      pool = Array.from({ length: 4 }, () => new Float32Array(length));
      this.bufferPool.set(poolKey, pool);
    }
    // Pop and reuse the last buffer
    const buf = pool.pop()!;
    // If pool is low, refill
    if (pool.length < 2) {
      pool = Array.from({ length: 4 }, () => new Float32Array(poolKey));
      this.bufferPool.set(poolKey, pool);
    }
    return buf;
  }

  private releasePool(buf: Float32Array): void {
    const poolKey = Math.pow(2, Math.ceil(Math.log2(buf.length)));
    let pool = this.bufferPool.get(poolKey);
    if (!pool) {
      pool = [];
      this.bufferPool.set(poolKey, pool);
    }
    // Only release if not already in pool
    if (!pool.includes(buf)) pool.push(buf);
  }

  /** Allocates a zero-filled Float32Array of the given length using the pool. */
  private allocateZeroFill(length: number): Float32Array {
    const buf = this.getPool(length);
    buf.fill(0);
    return buf;
  }

  /** itSynth scratch buffer (mono buffer + one-element block array), allocated once per channel. */
  private itScratchFor(channel: string, length: number): { buffer: Float32Array; block: Float32Array[] } {
    let entry = this.itScratch.get(channel);
    if (!entry || entry.buffer.length !== length) {
      // Der Block MUSS auf denselben Puffer zeigen, in den gerendert wird –
      // ein zweiter Null-Puffer lieferte dem Graph dauerhaft Stille.
      const buffer = this.allocateZeroFill(length);
      entry = { buffer, block: [buffer] };
      this.itScratch.set(channel, entry);
    }
    return entry;
  }
  /**
   * Wiederverwendbarer Render-Scratch je SFZ-Kanal (Mono-Puffer + das
   * einelementige Block-Array). Vorher entstanden hier pro Block und Kanal ein
   * `new Float32Array(length)` und ein `[mono]` – Allokationen im
   * Audio-Render-Pfad (AGENTS.md §5). `V2SinkEngine.setExternalSource` reicht
   * die Referenz nur bis zum Ende desselben `render()`-Aufrufs durch
   * (`V2SinkEngine.render`, External-Blöcke werden nur gelesen), Wiederverwendung ist daher unkritisch.
   */
  private readonly sfzScratch = new Map<V2Channel, { buffer: Float32Array; block: Float32Array[] }>();
  private readonly itScratch = new Map<string, { buffer: Float32Array; block: Float32Array[] }>();
  /**
   * RT-AUDIT-P0-007: Fehlerpfad. Eine Exception in `process()` würde den
   * Prozessor dauerhaft abschalten (DAW stumm). Fehler werden gefangen:
   * Stille für diesen Block, Zähler, gedrosselte `render-error`-Meldung.
   */
  private readonly faults = new V2RenderFaultGuard(sampleRate);
  /** TODO K1: vorallokierte Watchdog-Meldung an den Main-Thread. */
  private readonly watchdogMsg: { type: 'watchdog-trip'; channel: string; reason: WatchdogReason } = {
    type: 'watchdog-trip', channel: 'channel1', reason: 'nan',
  };
  /**
   * TODO K1 (a): Zeitbudget je Master-Insert an perforMONK, etwa 1×/s, vorallokiert
   * (nur `.set()` in process()). Ohne Feintimer genau eine Meldung `available: false`.
   */
  private readonly stageBudgetMsg = {
    type: 'stage-budget' as const, available: false, budgetMs: 0,
    plugins: PROCESSOR_WATCHDOG_PLUGINS as readonly string[],
    lastMs: new Float64Array(PROCESSOR_WATCHDOG_PLUGINS.length),
    maxMs: new Float64Array(PROCESSOR_WATCHDOG_PLUGINS.length),
    overruns: new Int32Array(PROCESSOR_WATCHDOG_PLUGINS.length),
  };
  private stageBudgetBlocks = 0;
  private stageBudgetUnavailableSent = false;
  /** V2Meters for audio metering (RT-AUDIT-P0-005). */
  private readonly meters: V2Meters;
  /**
   * RT-AUDIT-P0-005: Mess-SAB. Der Prozessor erzeugt ihn (falls nicht per
   * `processorOptions.meterSab` hereingereicht) und übergibt ihn EINMAL per
   * `meter-sab` an den Main-Thread.
   */
  private readonly meterSab: MeterBuffer;
  /** Ohne geteilten Speicher: Blöcke bis zur nächsten Kopie der Messwerte (~30 Hz). */
  private meterCopyIn = 0;
  private meterSabSent = false;
  /** Float32View on the meter Sab for direct write access (RT-AUDIT-P1-017). */
  private readonly view: Float32Array;
  /** Worklet-Driftmessung (zweite Underrun-Quelle): letzter Messzeitpunkt/-block. */
  private meterDriftBlocks = 0;
  private meterDriftLastMs = 0;
  /**
   * RT-AUDIT-P1-010 (Schritt 2): Steuer-Ring (SharedArrayBuffer) für kleine,
   * häufige Steuerdaten. `null` = ohne crossOriginIsolated, dann alles per Port.
   */
  private controlRing: ControlRing | null = null;
  /** Vorallokierter Datensatz-Puffer für `ControlRing.peek`. */
  private readonly ringRecord = new Float64Array(CONTROL_RECORD_WORDS);
  /** Verarbeitete Port-Nachrichten (Int32, wrap-sicher verglichen). */
  private portSeqSeen = 0;
  /** Wiederverwendete Optionen für Ring-Sample-Trigger. */
  private readonly ringSampleOptions: V2SampleTriggerOptions = { loop: false, rate: 1, offset: 0, startSample: 0 };

  // --- CPU-Budget-Messung (PERF-P3-001) -------------------------------------
  // Ausschliesslich opt-in ueber `processorOptions.measure` (Default aus, im
  // Betrieb also null zusaetzliche Messkosten ausser zwei Zeitstempeln pro Block).
  /** Nicht `readonly`: die Messung schaltet sich bei Fehlern selbst ab (s. recordCpu). */
  private measure: boolean;
  private blocks = 0;
  private sumMs = 0;
  private maxMs = 0;

  // --- Deadline-Treue (PERF-P3-002) -----------------------------------------
  // `performance` ist im AudioWorkletGlobalScope nicht exponiert. Das ist per
  // Spec so (WorkletGlobalScope ist kein WorkerGlobalScope) und gilt in JEDEM
  // Chromium – live verifiziert 2026-09-13: im Prozessor-Scope ist `typeof
  // performance === 'undefined'`, waehrend `Date`, `currentTime`,
  // `currentFrame` und `sampleRate` vorhanden sind. Eine belastbare
  // Max-Blockzeit ist ueber eine Wall-Clock dort also nicht zu bekommen, und
  // kein Browser-Update wird das aendern.
  //
  // Die belastbare Quelle ist der Audio-Zaehler selbst: `currentFrame` springt
  // genau dann um mehr als einen Render-Quantum, wenn der Audio-Thread einen
  // Block nicht rechtzeitig geliefert hat. Das ist aufloesungsunabhaengig (kein
  // Quantisierungsproblem wie bei `Date.now()`) und beantwortet die eigentlich
  // interessante Frage: wurde eine Deadline verpasst?
  private lastFrame = -1;
  /** Summe der uebersprungenen Render-Quanten seit Messbeginn. */
  private missedQuanta = 0;
  /** Groesste beobachtete Luecke in Quanten (1 = unauffaellig). */
  private maxGapQuanta = 0;
  /** Anzahl der process()-Aufrufe, auf die eine Luecke folgte. */
  private stallEvents = 0;

  /**
   * Zeitquelle fuer den MITTELWERT. `performance` ist im
   * AudioWorkletGlobalScope NICHT garantiert vorhanden – live gemessen
   * 2026-09-11 (headless Chromium): `typeof performance === 'undefined'`. Ein
   * direkter `performance.now()`-Aufruf warf dort in JEDEM Block eine
   * ReferenceError, der Prozessor starb und lieferte nur noch Stille. Deshalb
   * Feature-Test + `Date.now()`-Rueckfall (1 ms Auflösung, fuer Mittelwerte
   * ausreichend – der Bericht weist `timer` aus). Fuer die Deadline-Treue ist
   * diese Quelle bewusst NICHT massgeblich (s. oben), sondern `currentFrame`.
   */
  private readonly timer: 'performance' | 'date' =
    typeof performance !== 'undefined' && typeof performance.now === 'function' ? 'performance' : 'date';
  /** Ein Block = 128 Frames; das ist das Echtzeit-Budget pro process()-Aufruf. */
  private readonly budgetMs = (128 / sampleRate) * 1000;
  private static readonly REPORT_EVERY = 250; // ~0,67 s bei 48 kHz

  private nowMs(): number {
    return this.timer === 'performance' ? performance.now() : Date.now();
  }

  constructor(options?: AudioWorkletNodeOptions) {
    super();
    const opts = (options?.processorOptions ?? {}) as { measure?: boolean; meterSab?: SharedArrayBuffer };
    this.measure = opts.measure === true;
    // RT-AUDIT-P0-005: Mess-SAB (vom Main-Thread hereingereicht oder hier
    // erzeugt). Er wird NICHT im Konstruktor gepostet (s. Hinweis unten),
    // sondern im ersten process()-Block per `meter-sab` übergeben.
    const meterSab = opts.meterSab;
    this.meterSab = isSharedBuffer(meterSab) ? meterSab : createMeterBuffer();
    this.meters = new V2Meters(sampleRate, this.meterSab);
    this.view = new Float32Array(this.meterSab);
    // WICHTIG (live gemessen 2026-09-11): NICHT im Konstruktor posten. Ein
    // `this.port.postMessage()` an dieser Stelle brachte den Prozessor zum
    // Scheitern – der Knoten lieferte danach Stille und es kamen keine
    // Nachrichten an. Die Messung meldet sich deshalb im ersten process()-Block
    // (recordCpu sendet den ersten Bericht sofort).
    const handleMessage = (e: MessageEvent<V2SinkMessage | { type: 'backend-source-ring' | 'stem-capture-ring' | 'stem-capture-chunk'; buffer: SharedArrayBuffer } | { type: 'stem-capture-stop' }>) => {
      if (e.data?.type === 'backend-source-ring') { this.backendSourceRing = new BackendMainSourceRing(e.data.buffer); return; }
      if (e.data?.type === 'stem-capture-ring') { this.stemCaptureRing = new StemCaptureRing(e.data.buffer); return; }
      if (e.data?.type === 'stem-capture-chunk') { this.stemCaptureRing?.addChunk(e.data.buffer); return; }
      if (e.data?.type === 'stem-capture-stop') { this.stemCaptureRing = null; return; }
      const msg = e.data;
      if (!msg || typeof msg.type !== 'string') return;
      switch (msg.type) {
        case 'test-tone':
          this.engine.setTestTone(Boolean(msg.active), msg.freq, msg.amplitude);
          break;
        case 'gain-db':
          if (msg.channel && typeof msg.db === 'number') this.engine.setChannelGainDb(msg.channel, msg.db);
          break;
        case 'pan':
          if (msg.channel && typeof msg.pan === 'number') this.engine.setChannelPan(msg.channel, msg.pan);
          break;
        case 'channel-filter':
          if (msg.channel && typeof msg.value === 'number') this.engine.setChannelFilter(msg.channel, msg.value);
          break;
        case 'channel-eq':
          if (msg.channel && typeof msg.low === 'number' && typeof msg.mid === 'number' && typeof msg.high === 'number') {
            this.engine.setChannelEq(msg.channel, msg.low, msg.mid, msg.high);
          }
          break;
        case 'master-gain':
          if (typeof msg.value === 'number') this.engine.setMasterGain(msg.value);
          break;
        case 'follow-transport': {
          if (typeof msg.bpm === 'number') this.clock.bpm = msg.bpm;
          if (msg.stepCount === 16 || msg.stepCount === 32) this.clock.stepCount = msg.stepCount;
          if (typeof msg.transportEpoch === 'number' && Number.isFinite(msg.transportEpoch)) this.transportEpoch = msg.transportEpoch;
          this.clock.swing = 0;
          if (msg.playing === true && typeof msg.followPosition === 'number' && Number.isFinite(msg.followPosition)
            && typeof msg.followFrame === 'number' && Number.isFinite(msg.followFrame)) {
            if (!this.follower || !this.clock.playing) {
              this.stepQueue.clear();
              this.engine.metronome.resetBar();
            }
            this.follower = true;
            this.followPosition = msg.followPosition;
            this.followFrame = msg.followFrame;
            this.followPending = true;
            this.sourceClock.bpm = this.clock.bpm;
            this.sourceClock.stepCount = this.clock.stepCount;
            this.sourcePosition = typeof msg.sourcePosition === 'number' && Number.isFinite(msg.sourcePosition) ? msg.sourcePosition : msg.followPosition;
          } else if (msg.playing === false && this.follower) {
            this.follower = false;
            this.sourceClock.playing = false;
            this.followPending = false;
            this.clock.playing = false;
            this.stepQueue.clear();
            if (this.engine.metronome.countInActive) {
              this.engine.metronome.cancelCountIn();
              this.countInMsg.state = 'cancelled';
              this.port.postMessage(this.countInMsg);
            }
            this.engine.metronome.resetBar();
          }
          break;
        }
        case 'transport': {
          // TODO 2.6 I1: eigener Transport (Halter) beendet den Folgemodus.
          if (typeof msg.playing === 'boolean') { this.follower = false; this.followPending = false; this.sourceClock.playing = false; }
          // AUDIO-2026-11-06-002: Epoch des Starts uebernehmen (kommt mit jedem
          // transport-Paket; fehlt sie, bleibt die letzte gueltig).
          if (typeof msg.transportEpoch === 'number' && Number.isFinite(msg.transportEpoch)) {
            this.transportEpoch = msg.transportEpoch;
          }
          if (typeof msg.bpm === 'number') this.clock.bpm = msg.bpm;
          if (typeof msg.swing === 'number') this.clock.swing = msg.swing;
          if (typeof msg.gate === 'number') this.clock.gate = msg.gate;
          if (msg.stepCount === 16 || msg.stepCount === 32) {
            this.clock.stepCount = msg.stepCount;
            for (const channel of V2_CHANNELS) {
              const pattern = this.patterns.get(channel);
              if (pattern && pattern.length !== msg.stepCount) {
                this.patterns.set(channel, emptyPattern(msg.stepCount));
              }
            }
          }
          if (typeof msg.playing === 'boolean') {
            // RT-AUDIT-P0-003: Stopp/Neustart verwirft vorgemerkte Steps.
            this.stepQueue.clear();
            // TODO 2.6 I1: Start/Stopp → nächster Klick ist die Eins.
            this.engine.metronome.resetBar();
            if (msg.playing) {
              this.clock.reset();
              this.clock.playing = true;
              this.transportStartPending = true;
            } else {
              this.clock.playing = false;
              this.transportStartPending = false;
              // TODO 2.6 I2: Transport-Stopp bricht einen laufenden Vorzähler ab.
              if (this.engine.metronome.countInActive) {
                this.engine.metronome.cancelCountIn();
                this.countInMsg.state = 'cancelled';
                this.port.postMessage(this.countInMsg);
              }
            }
          }
          break;
        }
        case 'metronome':
          // TODO 2.6 I1/I3: nur Zustand setzen (Message-Handler, nicht process()).
          if (typeof msg.metronomeEnabled === 'boolean') this.engine.metronome.setEnabled(msg.metronomeEnabled);
          if (typeof msg.metronomeVolume === 'number') this.engine.metronome.setVolume(msg.metronomeVolume);
          if (typeof msg.timeSignature === 'string') this.engine.metronome.setTimeSignature(msg.timeSignature);
          break;
        case 'tempo-map': {
          // TODO 2.6 I4: Tempo-/Taktart-Tabelle kopieren (Message-Handler, nicht process()).
          const n = typeof msg.tempoCount === 'number' ? msg.tempoCount : 0;
          const starts = Array.isArray(msg.tempoStarts) ? msg.tempoStarts : [];
          const bpms = Array.isArray(msg.tempoBpms) ? msg.tempoBpms : [];
          this.clock.setTempoTable(starts, bpms, n);
          this.sourceClock.setTempoTable(starts, bpms, n);
          this.engine.metronome.setMeterTable(starts, Array.isArray(msg.tempoNums) ? msg.tempoNums : [], Array.isArray(msg.tempoDens) ? msg.tempoDens : [], n);
          break;
        }
        case 'frame-mark':
          // TODO J2: Punch-out-Marke setzen/aufheben (Message-Handler, nicht process()).
          if (typeof msg.markFrame === 'number') this.frameMark.arm(msg.markFrame);
          else this.frameMark.cancel();
          break;
        case 'count-in':
          // TODO 2.6 I2: Vorzähler scharf schalten (1|2) oder abbrechen (0).
          if (msg.countInBars === 1 || msg.countInBars === 2) {
            if (this.clock.playing || this.follower) this.engine.metronome.armCountIn(msg.countInBars);
            else { this.countInMsg.state = 'no-transport'; this.port.postMessage(this.countInMsg); }
          } else this.engine.metronome.cancelCountIn();
          break;
        case 'pattern':
          if (msg.channel && Array.isArray(msg.steps) && (msg.steps.length === 16 || msg.steps.length === 32)) {
            this.patterns.set(msg.channel, [...msg.steps]);
          }
          break;
        case 'sample-load':
          // RT-AUDIT-P1-010: per Transfer übergeben – hier wird nichts kopiert.
          if (typeof msg.id === 'string' && msg.left instanceof Float32Array && msg.left.length > 0) {
            const pooled: PooledSample = {
              left: msg.left,
              right: msg.right instanceof Float32Array ? msg.right : null,
              sourceRate: typeof msg.sourceRate === 'number' ? msg.sourceRate : sampleRate,
            };
            this.samplePool.set(msg.id, pooled);
            // Neu geladene Daten unter einer bereits zugeordneten ID übernehmen.
            for (const [channel, id] of this.channelSampleIds) {
              if (id === msg.id) this.engine.setSampleBuffer(channel, pooled.left, pooled.right, pooled.sourceRate);
            }
          }
          break;
        case 'sample-assign':
          if (msg.channel && typeof msg.id === 'string') {
            const pooled = this.samplePool.get(msg.id);
            if (msg.id === '') {
              this.engine.clearSampleBuffer(msg.channel);
              this.channelSampleIds.delete(msg.channel);
            } else if (pooled) {
              this.engine.setSampleBuffer(msg.channel, pooled.left, pooled.right, pooled.sourceRate);
              this.channelSampleIds.set(msg.channel, msg.id);
            }
          }
          break;
        case 'one-shot': {
          const pooled = typeof msg.id === 'string' ? this.samplePool.get(msg.id) : undefined;
          if (pooled && msg.channel) this.engine.triggerOneShot(msg.channel, pooled.left, pooled.sourceRate, typeof msg.velocity === 'number' ? msg.velocity : 1);
          break;
        }
        case 'drum-pattern':
          this.drums = msg.channel && Array.isArray(msg.drums) && msg.drums.length > 0 ? msg.drums : null;
          if (msg.channel) this.drumChannel = msg.channel;
          break;
        case 'own-sources':
          this.ownSources = new Set(Array.isArray(msg.ownSources) ? msg.ownSources : []);
          break;
        case 'control-ring':
          // RT-AUDIT-P1-010 (Schritt 2): Steuer-Ring einmalig anbinden (SAB geteilt, nicht kopiert).
          if (msg.ring && msg.ring.state instanceof SharedArrayBuffer && msg.ring.data instanceof SharedArrayBuffer) {
            this.controlRing = ControlRing.attach(msg.ring);
          }
          break;
        case 'watchdog-reset':
          if (msg.channel) this.engine.resetWatchdog(msg.channel);
          break;
        case 'sample-patch': {
          // dropMONK: ein Stück eines geladenen Titels ersetzen (kleine Portionen, vor der Abspielstelle).
          const pooled = typeof msg.id === 'string' ? this.samplePool.get(msg.id) : undefined;
          const at = msg.at;
          if (!pooled || !(msg.left instanceof Float32Array) || typeof at !== 'number' || at < 0 || at + msg.left.length > pooled.left.length) break;
          pooled.left.set(msg.left, at);
          if (pooled.right && at + msg.left.length <= pooled.right.length) pooled.right.set(msg.right instanceof Float32Array ? msg.right : msg.left, at);
          break;
        }
        case 'synti':
          if (!msg.synti) break;
          this.synti ??= new SyntiBank(sampleRate, 128);
          if (msg.synti.kind === 'pattern') this.syntiHasPattern = msg.synti.pattern !== null;
          this.synti.handle(msg.synti);
          break;
        case 'sample-unload':
          // Nur aus dem Pool nehmen; ein noch zugeordneter Kanal behält seine Referenz.
          if (typeof msg.id === 'string') this.samplePool.delete(msg.id);
          break;
        case 'sample-trigger':
          if (msg.channel) {
            const at = msg.alignTo;
            // Explicit startSample wins (SYNC path); otherwise derive from alignTo.
            const startSample = typeof msg.startSample === 'number' && Number.isFinite(msg.startSample)
              ? Math.max(0, Math.floor(msg.startSample))
              : (at ? this.engine.samplesUntil(at.channel, at.position, at.deck) ?? 0 : undefined);
            const opts = { loop: msg.loop, rate: msg.rate, offset: msg.offset, loopStart: msg.loopStart, loopEnd: msg.loopEnd, startSample };
            if (typeof msg.deck === 'number') this.engine.triggerDeck(msg.deck, msg.channel, opts);
            else this.engine.triggerSample(msg.channel, opts);
          }
          break;
        case 'sample-stop':
          if (typeof msg.deck === 'number') this.engine.stopDeck(msg.deck);
          else if (msg.channel) { this.engine.stopSample(msg.channel); this.engine.stopOneShots(msg.channel); }
          break;
        case 'sample-rate':
          if (typeof msg.rate !== 'number') break;
          if (typeof msg.deck === 'number') this.engine.setDeckRate(msg.deck, msg.rate);
          else if (msg.channel) this.engine.setSampleRate(msg.channel, msg.rate);
          break;
        case 'keylock-wasm':
          // F2: Rubber Band hier (Port-Handler) instanziieren, nie in process();
          // Fehler → WSOLA-Rückfall bleibt aktiv.
          if (msg.wasm instanceof ArrayBuffer) {
            void WebAssembly.compile(msg.wasm)
              .then((module) => instantiateRubberBand(module))
              .then((rb) => { this.engine.setKeyLockRubberBand(rb); this.port.postMessage({ type: 'keylock-ready' }); })
              .catch((err) => console.warn('[v2SinkProcessor] Rubber Band nicht verfügbar, WSOLA bleibt:', err));
          }
          break;
        case 'sample-keylock':
          if (typeof msg.deck === 'number') this.engine.setDeckKeyLock(msg.deck, msg.keyLock === true);
          else if (msg.channel) this.engine.setSampleKeyLock(msg.channel, msg.keyLock === true);
          break;
        case 'sample-loop': {
          const loop = typeof msg.loopStart === 'number' && typeof msg.loopEnd === 'number' ? { start: msg.loopStart, end: msg.loopEnd } : null;
          if (typeof msg.deck === 'number') this.engine.setDeckLoop(msg.deck, loop);
          else if (msg.channel) this.engine.setSampleLoop(msg.channel, loop);
          break;
        }
        case 'synth-source':
          if (msg.channel && typeof msg.freq === 'number') {
            this.engine.setSynthSource(msg.channel, {
              freq: msg.freq,
              voice: msg.voice ?? 'lead',
              // FEAT-P3-002: optionale Quellen-Parameter durchreichen.
              amount: msg.amount,
              modIndex: msg.modIndex,
            });
          }
          break;
        case 'mute':
          if (msg.channel && typeof msg.muted === 'boolean') {
            this.engine.setChannelMuted(msg.channel, msg.muted);
          }
          break;
        case 'synth-trigger':
          if (msg.channel) {
            this.engine.triggerSynth(msg.channel, typeof msg.velocity === 'number' ? msg.velocity : 1);
          }
          break;
        case 'sfz-regions': {
          // RT-AUDIT-P1-010: Regionen sind im Main-Thread geparst, Quellen per Transfer.
          if (msg.channel && Array.isArray(msg.regions)) {
            const bank = new SfzVoiceBankCore(sampleRate, 0.002, 0.08);
            bank.loadParsed(msg.regions, (msg.sources ?? {}) as SfzSourceMap);
            this.sfzBanks.set(msg.channel, bank);
          }
          break;
        }
        case 'sfz-note-on':
          if (msg.channel && typeof msg.note === 'number') {
            this.sfzBanks.get(msg.channel)?.noteOn(msg.note, msg.velocity ?? 100);
          }
          break;
        case 'sfz-note-off':
          if (msg.channel && typeof msg.note === 'number') {
            this.sfzBanks.get(msg.channel)?.noteOff(msg.note);
          }
          break;
        case 'sfz-control':
          if (msg.channel) {
            this.sfzBanks.get(msg.channel)?.setControl(msg.bendSemis ?? 0, msg.exprGain ?? 1);
          }
          break;
        case 'monitor-plan':
          if (msg.plan) {
            this.engine.applyMonitorRouting(msg.plan);
          }
          break;
        case 'spatial-pcm-transport':
          try {
            const shared=msg.shared as SpatialPcmShared;
            if(shared.sampleRate!==sampleRate)throw new RangeError('Spatial sample-rate mismatch');
            const transport=new SpatialPcmTransport(shared);
            if(!msg.spatialPlan)throw new RangeError('Missing spatial plan');
            this.engine.configureSpatialSourceBus(msg.spatialPlan);
            if(transport.channels!==msg.spatialPlan.satellites.length)
              throw new RangeError('Spatial transport/plan channel mismatch');
            this.spatialTransport=transport;
            this.port.postMessage({type:'spatial-pcm-ready',channels:transport.channels});
          }catch(e){
            this.spatialTransport=null;
            this.engine.configureSpatialSourceBus(null);
            this.port.postMessage({type:'spatial-pcm-error',reason:String(e)});
          }
          break;
        case 'spatial-pcm-disable':
          this.spatialTransport=null;
          this.engine.configureSpatialSourceBus(null);
          break;
        case 'spatial-demo':
          try{
            // Bahnzeit zum Beginn des nächsten Blocks (Audio-Uhr, keine UI-Takte).
            const now=typeof currentFrame==='number'?currentFrame/sampleRate:0;
            this.engine.setSpatialDemoMotion(msg.channel as V2Channel,msg.demo??null,msg.demoRoom??null,
              now-(msg.demoStartAudioSec??now),sampleRate);
          }catch{/* bus not configured / invalid demo */}
          break;
        case 'spatial-plan':
          try{
            if(!msg.spatialPlan||!this.spatialTransport||msg.spatialPlan.satellites.length!==this.spatialTransport.channels)
              throw new RangeError('Spatial plan/transport channel mismatch');
            this.engine.setSpatialSourcePlan(msg.spatialPlan);
            this.port.postMessage({type:'spatial-plan-ready',channels:this.spatialTransport.channels});
          }catch(e){this.port.postMessage({type:'spatial-plan-error',reason:String(e)});}
          break;
        case 'spatial-channel-gains':
          try{this.engine.setSpatialChannelGains(msg.spatialGains??[],sampleRate);}catch{/* bus not configured */}
          break;
        case 'spatial-track-position':
          try{this.engine.setSpatialTrackPosition(msg.channel as V2Channel,msg.position!);}catch{/* invalid position */}
          break;
        case 'output-layout':
          if (typeof msg.layoutId === 'string') {
            this.engine.setOutputLayout(msg.layoutId);
          }
          break;
        case 'master-eq-bands':
          // TODO 2.4 A2: ungültige Sätze verwirft die Engine selbst.
          if (msg.gains) this.engine.setMasterEqBands(msg.gains, msg.preampDb, msg.types, msg.slopes, msg.channels, msg.design);
          break;
        case 'master-compare':
          this.engine.setMasterCompare(msg.compareBypass === true, Number(msg.compareGainDb ?? 0));
          break;
        case 'master-eq-compare':
          this.engine.setMasterEqCompare(Number(msg.compareGainDb ?? 0), msg.deltaSolo === true);
          break;
        case 'master-dsp':
          this.engine.setMasterDsp(
            msg.cutoff ?? 20000,
            msg.resonance ?? 0.5,
            msg.depth ?? 0,
            msg.drive ?? 0,
            msg.highpass ?? 20,
          );
          break;
        case 'master-dsp-oversampling':
          // DSP-P1-OVS-001: Oversampling des Master-DSP-Saettigers (1 | 2 | 4).
          this.engine.setMasterDspOversampling(Number(msg.factor));
          break;
        case 'master-mod-matrix':
          // FEAT-P3-002: optionale Modulations-Matrix (LFO → Master-Gain).
          this.engine.setMasterModMatrix(Boolean(msg.modEnabled), msg.modRate ?? 0.5, msg.modDepth ?? 0.35);
          break;
        case 'master-reverb':
          // FEAT-P3-002: optionale HQ-Reverb (4-Leitungs-FDN).
          this.engine.setMasterReverb(
            Boolean(msg.reverbEnabled),
            msg.reverbMix ?? 0.3,
            msg.reverbDecayS ?? 2,
            msg.reverbDamping ?? 0.35,
            msg.reverbSizeScale ?? 1,
          );
          break;
        case 'channel-send':
          if (msg.channel && typeof msg.value === 'number') this.engine.setChannelSend(msg.channel, msg.value);
          break;
        case 'send-macro':
          if (typeof msg.value === 'number') this.engine.setSendMacro(msg.value);
          break;
        case 'source-dsp':
          this.engine.setSourceDsp(msg.active === true, msg.dspParams && typeof msg.dspParams === 'object' ? msg.dspParams : {}, String(msg.dspEpoch ?? ''));
          break;
        case 'master-macro-filter':
          if (typeof msg.value === 'number') this.engine.setMasterMacroFilter(msg.value);
          break;
        case 'desk-master':
          if (typeof msg.value === 'number') this.engine.setDeskMasterLevel(msg.value);
          break;
        case 'spatial-return':
          this.engine.setSpatialReturn(msg.active === true, msg.spatialPan, msg.spatialWidth, Array.isArray(msg.sourceSends) ? msg.sourceSends : undefined);
          break;
        case 'send-effect':
          this.engine.setSendEffect(msg.active === true, msg);
          break;
        case 'master-fx':
          this.engine.setMasterFx(msg.wet ?? 0, msg.feedback ?? 0.6, msg.rate ?? 0.5, msg.depth ?? 0.5);
          break;
        case 'master-dynamics':
          this.engine.setMasterDynamics(
            Boolean(msg.enabled),
            msg.threshold ?? -18,
            msg.ratio ?? 3,
            msg.makeup ?? 0,
          );
          break;
        case 'master-limiter':
          this.engine.setMasterLimiter(msg.active === true, msg.parameters, typeof msg.value === 'number' ? msg.value : 0);
          break;
        case 'master-mastering':
          this.engine.setMasterMastering(
            msg.threshold ?? -14,
            msg.ratio ?? 3,
            msg.makeup ?? 1,
            msg.ceiling ?? 0.98,
          );
          break;

        case 'it-config':
          if (msg.def) this.engine.itConfig(msg.def);
          break;
        case 'it-note-on':
          this.engine.itNoteOn(msg.note as number | string, msg.velocity ?? 1);
          break;
        case 'it-note-off':
          this.engine.itNoteOff(msg.note as number | string ?? undefined, msg.fast ?? false);
          break;
        case 'it-all-off':
          this.engine.itAllNotesOff();
          break;
        case 'it-automate':
          this.engine.itAutomate(String(msg.param ?? ''), Number(msg.value), Number(msg.rampTime ?? 0.02));
          break;
        default:
          break;
      }
    };
    // RT-AUDIT-P0-007: eine kaputte Nachricht darf weder den Port-Handler noch
    // den Prozessor beschädigen – Fehler fangen und als `message-error` melden.
    this.port.onmessage = (e: MessageEvent<V2SinkMessage>) => {
      // RT-AUDIT-P1-010 (Schritt 2): Gesamtreihenfolge Ring ↔ Port erhalten.
      // Erst die VOR dieser Nachricht geschriebenen Ring-Datensätze anwenden,
      // dann zählen (JEDE Port-Nachricht, auch kaputte – der Sink zählt
      // identisch). Ring-Datensätze NACH dieser Nachricht warten auf sie.
      try {
        this.drainControlRing();
      } catch (err) {
        this.faults.onMessageError(err, 'control-ring', this.port);
      }
      this.portSeqSeen = (this.portSeqSeen + 1) | 0;
      try {
        handleMessage(e);
      } catch (err) {
        this.faults.onMessageError(err, (e?.data as { type?: unknown } | null | undefined)?.type, this.port);
      }
    };
    // Nicht deserialisierbare Nachrichten (z. B. ein WebAssembly.Module) kommen hier statt in
    // `onmessage` an. Der Sink hat sie gezählt: ohne Mitzählen wartete danach JEDER Ring-Datensatz
    // (Fader, ▶ am Kanal) auf die nächste Port-Nachricht – ■ löste dann das ▶ davor aus.
    this.port.onmessageerror = () => {
      this.portSeqSeen = (this.portSeqSeen + 1) | 0;
      this.faults.onMessageError(new Error('Nachricht nicht lesbar'), 'messageerror', this.port);
    };
  }

  /**
   * RT-AUDIT-P0-007: Jeder Fehler im Render wird gefangen. Ausgang bleibt für
   * diesen Block stumm, der Prozessor bleibt am Leben (`return true`) und der
   * nächste Block rendert normal. Im fehlerfreien Pfad kostet das try/catch
   * nichts und allokiert nichts.
   */
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    try {
      return this.renderBlock(inputs, outputs);
    } catch (e) {
      this.faults.onRenderError(e, outputs, currentFrame, this.port);
      return true;
    }
  }

  private syntiStep(abs: number, offset: number, secondsPerStep: number): void {
    if (!this.synti) return;
    this.synti.step(abs, offset, secondsPerStep * sampleRate);
    this.syntiStepMsg.absStep = abs;
    this.port.postMessage(this.syntiStepMsg);
  }

  private drumStep(abs: number, offset: number): void {
    const drums = this.drums;
    if (!drums) return;
    const hits = drums[abs % drums.length];
    for (let h = 0; h < hits.length; h++) {
      const hit = hits[h], pooled = this.samplePool.get(hit.id);
      if (pooled) this.engine.triggerOneShot(this.drumChannel, pooled.left, pooled.sourceRate, hit.gain, offset + hit.delaySec * sampleRate);
    }
    this.drumStepMsg.absStep = abs;
    this.port.postMessage(this.drumStepMsg);
  }

  /** Kanal, auf dem ein Muster-Step erklingt: das eigene Sample, sonst gehören Kick, Bass und Lead zur Drum-Quelle. */
  private patternOutput(channel: V2Channel): V2Channel {
    return !this.engine.hasSample(channel) && DRUM_PATTERN_ROLES.has(channel) ? 'channel3' : channel;
  }

  /** TODO J5: Kanäle, die dieser Step wirklich auslöst (Bit 0 = channel1); beim Folger nur eigene Quellen. */
  private patternHits(step: number): number {
    let hits = 0;
    for (let c = 0; c < V2_CHANNELS.length; c++) {
      const channel = V2_CHANNELS[c];
      // AUDIO-P0-001: Mute-Parität – stummgeschaltete Kanäle triggern nicht.
      if (!this.patterns.get(channel)?.[step] || this.engine.isChannelMuted(channel)) continue;
      if (this.follower && !this.ownSources.has(this.patternOutput(channel))) continue;
      hits |= 1 << c;
    }
    return hits;
  }

  private playHits(hits: number, startSample: number): void {
    for (let c = 0; c < V2_CHANNELS.length; c++) {
      if (!(hits & (1 << c))) continue;
      const channel = V2_CHANNELS[c];
      if (this.engine.hasSample(channel)) {
        // Phase 3: Sample-Player als V2-Source – Step retriggert das Sample
        // sample-genau am Step (nicht mehr am Blockanfang).
        this.stepSampleOptions.startSample = startSample;
        this.engine.triggerSample(channel, this.stepSampleOptions);
      } else {
        // Synth-/Step-Quelle (registrierte Frequenz oder Rollen-Default) als
        // Stimme im persistenten Voice-Pool der Engine (RT-AUDIT-P0-001).
        this.engine.scheduleSynth(channel, startSample, DEFAULT_STEP_VELOCITY, Number.NaN, this.patternOutput(channel));
      }
    }
  }

  /** Wie der Folger-Klick: nur bei mehr als 2 ms Abweichung neu setzen. */
  private alignSourceClock(): void {
    const clock = this.sourceClock;
    const target = clock.advancePosition(this.sourcePosition, currentFrame - this.followFrame);
    const samplesPerStep = (sampleRate * 60) / Math.min(300, Math.max(30, clock.bpmAtPosition(target))) / 4;
    const current = this.sourceNextAbs - 1 + clock.phaseValue;
    if (clock.playing && Math.abs(target - current) * samplesPerStep <= sampleRate * 0.002) return;
    this.sourceNextAbs = clock.seek(target);
    clock.playing = true;
  }

  private renderBlock(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    // RT-AUDIT-P1-010 (Schritt 2): Steuer-Ring am Blockanfang leeren (allokationsfrei).
    this.drainControlRing();

    const output = outputs[0];
    if (!output || !output[0]) return true;

    const length = output[0].length;
    // PERF-P3-001: Startmarke nur bei aktivierter Messung (Default aus).
    const startedAt = this.measure ? this.nowMs() : 0;
    // PERF-P3-002: Deadline-Treue ueber den Audio-Zaehler – unabhaengig von der
    // groben Wall-Clock. Ebenfalls nur bei aktivierter Messung.
    const gapQuanta = this.measure ? this.trackFrameGap(length) : 1;

    // Phase 3 Rest: SFZ-/Instrument-Voices als V2-Quelle rendern (AudioWorklet).
    // Hot-Path ohne Allokation: Scratch-Puffer + Block-Array werden je Kanal
    // wiederverwendet und nur bei geaenderter Blocklaenge einmalig nachgezogen.
    let instrumentSfz: Float32Array | null = null;
    for (let b = 0; b < this.sfzBanks.banks.length; b++) {
      const bank = this.sfzBanks.banks[b];
      const channel = this.sfzBanks.channels[b];
      if (!bank.hasActiveVoices()) continue;
      const scratch = this.sfzScratchFor(channel, length);
      bank.renderBlock(scratch.buffer, length);
      this.engine.setExternalSource(channel, scratch.block);
      if (channel === 'channel5') instrumentSfz = scratch.buffer;
    }

    // RT-AUDIT-P0-006 / AUDIO-2026-11-06-001: itSynth ist die Instrument-Quelle
    // und liegt auf dem Instrument-Vertragskanal channel5 (nicht channel4 –
    // das ist syntisampler). Beide Instrumentquellen teilen den Kanal, deshalb
    // hier in den SFZ-Scratch summieren statt die erste Quelle zu überschreiben.
    if (this.engine.itSynth.hasActiveVoices()) {
      const itScratch = this.itScratchFor('channel5', length);
      this.engine.itSynth.renderBlock(itScratch.buffer);
      // Mute gilt auch für externe Quellen: die Engine prüft ihre Mute-Liste
      // nur für Sample- und Stimmenpfade, nicht für `setExternalSource`.
      // Die Stimme läuft weiter (Hüllkurve), nur der Kanal bleibt still.
      if (this.engine.isChannelMuted('channel5')) {
        // bewusst kein Source-Block in diesem Quantum
      } else if (instrumentSfz) {
        for (let i = 0; i < length; i++) instrumentSfz[i] += itScratch.buffer[i];
      } else {
        this.engine.setExternalSource('channel5', itScratch.block);
      }
    }


    // RT-AUDIT-P0-003: Zeitsprung rückwärts (Kontext-Neustart) → Queue leeren.
    if (currentFrame < this.lastQueueFrame) this.stepQueue.clear();
    this.lastQueueFrame = currentFrame;

    // TODO J2: Punch-out erreicht → einmal melden (vorallokiertes Objekt).
    if (this.frameMark.due(currentFrame, length)) {
      this.frameMarkMsg.frame = this.frameMark.firedFrame;
      this.frameMarkMsg.reached = currentFrame;
      this.port.postMessage(this.frameMarkMsg);
    }

    // TODO 2.6 I1: Folger an die gemeinsame Phase angleichen (nur bei Drift > 2 ms).
    if (this.followPending) {
      this.followPending = false;
      // TODO 2.6 I4: exakt über die Tempo-Map integriert (ohne Map linear wie bisher);
      // Drift-Schwelle im Tempo an der Zielposition.
      const target = this.clock.advancePosition(this.followPosition, currentFrame - this.followFrame);
      const sps = (sampleRate * 60) / Math.min(300, Math.max(30, this.clock.bpmAtPosition(target))) / 4;
      const current = this.followNextAbs - 1 + this.clock.phaseValue;
      if (!this.clock.playing || Math.abs(target - current) * sps > sampleRate * 0.002) {
        this.stepQueue.clear();
        this.followNextAbs = this.clock.seek(target);
        this.engine.metronome.alignToStep(this.followNextAbs);
        this.clock.playing = true;
      }
      this.alignSourceClock();
    }

    // Neue Steps der Clock (allokationsfrei) mit absolutem Frame vormerken.
    if (this.clock.playing) {
      const count = this.clock.processBlockInto(currentFrame, length, this.clockOut);
      if (this.follower) this.followNextAbs += count;
      for (let k = 0; k < count; k++) {
        const planned = this.clockOut[k];
        this.stepQueue.push(planned.frame, planned.step, planned.secondsPerStep, planned.absStep ?? -1);
      }
    }

    // Folger: Muster der eigenen Quellen laufen auf der echten Uhr mit – der Halter hört sie sofort,
    // und sein Beitrag zum Main enthält sie.
    if (this.follower) {
      const count = this.sourceClock.processBlockInto(currentFrame, length, this.clockOut);
      this.sourceNextAbs += count;
      for (let k = 0; k < count; k++) {
        const planned = this.clockOut[k];
        const at = planned.frame - currentFrame, abs = planned.absStep ?? -1;
        if (this.syntiHasPattern) this.syntiStep(abs >= 0 ? abs : planned.step, at, planned.secondsPerStep);
        this.drumStep(abs >= 0 ? abs : planned.step, at);
        const triggered = this.patternHits(planned.step);
        const msg = this.followStepMsg;
        msg.step = planned.step; msg.frame = planned.frame; msg.time = planned.frame / sampleRate;
        msg.secondsPerStep = planned.secondsPerStep; msg.triggered = triggered; msg.absStep = abs; msg.epoch = this.transportEpoch;
        this.port.postMessage(msg);
        this.playHits(triggered, at);
      }
    }

    // Alle Steps feuern, deren Frame in diesen Block fällt (verspätete bei 0).
    const fired = this.stepQueue.popDue(currentFrame, length, this.firedStart, this.firedStep, this.firedFrame, this.firedSps, this.firedAbs);
    for (let k = 0; k < fired; k++) {
      const startSample = this.firedStart[k];
      const step = this.firedStep[k];
      // TODO 2.6 I1: Metronom aus derselben Transport-Uhr, sample-genau, um die
      // Main-Latenz verzögert (Klick fällt mit dem hörbaren Main zusammen).
      const audibleFrame = this.firedFrame[k] + this.pdcLookaheadSamples;
      this.engine.metronome.onStep(step, startSample, this.pdcLookaheadSamples, audibleFrame, this.firedAbs[k]);
      // TODO 2.6 I2: Count-in-Schlag/Aufnahmestart (hörbarer Frame) melden.
      const ciEvent = this.engine.metronome.takeCountInEvent();
      if (ciEvent !== COUNT_IN_EVENT_NONE) {
        const ci = this.countInMsg;
        ci.state = ciEvent === COUNT_IN_EVENT_DONE ? 'done' : 'beat';
        ci.remaining = this.engine.metronome.countInEventRemaining;
        ci.beatsPerBar = this.engine.metronome.beatsPerBar;
        ci.frame = this.engine.metronome.countInEventFrame;
        ci.time = ci.frame / sampleRate;
        ci.epoch = this.transportEpoch;
        this.port.postMessage(ci);
      }
      // TODO 2.6 I1: Folger ist kein zweiter Transport – nur Klick/Count-in.
      if (this.follower) continue;
      if (this.syntiHasPattern) this.syntiStep(this.firedAbs[k] >= 0 ? this.firedAbs[k] : step, startSample, this.firedSps[k]);
      this.drumStep(this.firedAbs[k] >= 0 ? this.firedAbs[k] : step, startSample);

      const triggered = this.patternHits(step);

      // UI-/State-Sync: Step-Impuls mit exakter Audio-Zeit an den Main-Thread –
      // erst jetzt, wo der Step tatsächlich erklingt.
      // RT-AUDIT-P0-004-F1: Die Master-Kette verzögert das hörbare Signal real
      // um den Lookahead. Damit UI-Lauflicht/Capture denselben Zeitpunkt sehen
      // wie das Ohr, wird der gemeldete Frame um `pdcLookaheadSamples`
      // vorgezogen (Variante A; die Audio-Zeitachse selbst bleibt unberührt).
      this.port.postMessage({
        type: 'step',
        step,
        frame: audibleFrame,
        time: audibleFrame / sampleRate,
        swing: this.clock.swing,
        gate: this.clock.gate,
        secondsPerStep: this.firedSps[k],
        triggered,
        absStep: this.firedAbs[k],
        latency: this.pdcLookaheadSamples / sampleRate,
        // AUDIO-2026-11-06-002: Meldungen eines alten Laufs sind am Main-Thread
        // an der Epoch erkennbar (Stop+Start in schneller Folge).
        epoch: this.transportEpoch,
      });
      // IDEA-2026-10-07-A-F1: exakter Transport-Start (erster Step 0 nach Start)
      // für das Capture-Raster – einmal je Start, vorallokiertes Objekt.
      if (this.transportStartPending && step === 0) {
        this.transportStartPending = false;
        const started = this.transportStartedMsg;
        started.frame = audibleFrame;
        started.time = audibleFrame / sampleRate;
        started.epoch = this.transportEpoch;
        this.port.postMessage(started);
      }

      this.playHits(triggered, startSample);
    }

    const synti = this.synti;
    if (synti && length <= synti.left.length && synti.render(length) ) {
      if (this.syntiBlock.length === 0) this.syntiBlock.push(synti.left, synti.right);
      this.engine.setOverlaySource('channel4', this.syntiBlock);
    }

    const renderCtx = this.renderCtx;
    renderCtx.bufferSize = length;
    renderCtx.quantum = length / sampleRate;
    renderCtx.currentTime = currentTime;
    const rendered = this.engine.render(renderCtx);
    // TODO K1: Watchdog-Auslösung genau einmal melden (vorallokierte Meldung).
    for (let w = this.engine.watchdog.takeReport(); w >= 0; w = this.engine.watchdog.takeReport()) {
      const msg = this.watchdogMsg;
      msg.channel = V2_CHANNELS[w];
      msg.reason = watchdogReasonName(this.engine.watchdog.reasonOf(w)) ?? 'nan';
      this.port.postMessage(msg);
    }
    // TODO K1: Master-Inserts (EQ/DSP/FX/Mastering) über denselben Meldeweg.
    const pwd = this.engine.studio.processorWatchdog;
    for (let w = pwd.takeReport(); w >= 0; w = pwd.takeReport()) {
      const msg = this.watchdogMsg;
      msg.channel = PROCESSOR_WATCHDOG_PLUGINS[w];
      msg.reason = watchdogReasonName(pwd.reasonOf(w)) ?? 'nan';
      this.port.postMessage(msg);
    }
    this.reportStageBudget();
    if (this.spatialTransport && length === 128) {
      const frame = this.engine.getSpatialSourceFrame();
      if (frame) this.spatialTransport.publish(frame);
    }
    const stemRing = this.stemCaptureRing;
    if (stemRing) {
      // TODO J5: alle Kanäle desselben Quantums an denselben Offset (sampleguenau).
      const at = stemRing.beginBlock(currentFrame, length);
      if (at >= 0) {
        for (let c = 0; c < stemRing.channelCount; c++) {
          const src = V2_CHANNELS[stemRing.sourceIndexOf(c)];
          stemRing.writeChannel(c, at, src ? this.engine.studio.pans.get(src)?.outputs[0].buffer : null, length);
        }
        stemRing.commitBlock(at, length);
      } else if (stemRing.state !== 1 && stemRing.state !== 2) {
        this.stemCaptureRing = null;
      }
    }
    if (this.backendSourceRing) {
      for (let c = 0; c < V2_CHANNELS.length; c++) {
        this.backendSourceRing.write(c, this.engine.studio.sources.get(V2_CHANNELS[c])?.sourceBuffer, length, currentFrame);
      }
    }

    const channels = Math.min(output.length, rendered.length);
    for (let ch = 0; ch < channels; ch++) {
      const src = rendered[ch] ?? rendered[0];
      output[ch].set(src);
    }
    for (let ch = channels; ch < output.length; ch++) {
      output[ch].fill(0);
    }
    // TODO G7: zweiter Ausgang = privater DJ-Kopfhörer (Cue/Mix). Ausgang 0
    // bleibt unverändert; ohne Freigabe liefert der Mixer Stille.
    const hpOut = outputs[1];
    if (hpOut && hpOut.length > 0) {
      const hp = this.engine.getHeadphoneOutput();
      for (let ch = 0; ch < hpOut.length; ch++) {
        const dst = hpOut[ch];
        const src = hp ? (hp[ch] ?? hp[0]) : null;
        if (!src) { dst.fill(0); continue; }
        const n = dst.length < src.length ? dst.length : src.length;
        for (let i = 0; i < n; i++) dst[i] = src[i];
        if (n < dst.length) dst.fill(0, n);
      }
    }
    // Ausgang 2 = reiner Main dieses Geräts (ohne Vorhören, Klick und Hörpegel): Mitschnitt,
    // Mithörer und der Ton eigener Plugins für den DJ greifen hier ab.
    const mainOut = outputs[2];
    if (mainOut && mainOut.length > 0) {
      const main = this.engine.getMainOutput();
      for (let ch = 0; ch < mainOut.length; ch++) {
        const src = main ? (main[ch] ?? main[0]) : null;
        if (src && src.length === mainOut[ch].length) mainOut[ch].set(src); else mainOut[ch].fill(0);
      }
    }
    this.recordCpu(startedAt, gapQuanta);
    // RT-AUDIT-P0-005: Metering auf den hörbaren MAIN-Ausgang. SAB einmal per
    // `meter-sab` übergeben (nicht im Konstruktor, s. Hinweis dort).
    this.updateMeters(_inputs, output, length);
    return true;
  }

  /**
   * RT-AUDIT-P0-005: schreibt Peak/True-Peak/RMS/Korrelation/LUFS in den SAB
   * und erkennt Worklet-Underruns über die Wall-Clock-Drift (zweite Quelle
   * neben der Main-Thread-Messung via getOutputTimestamp).
   * RT-AUDIT-P1-017: erweiterte per-Kanal-Messung statt Approximation.
   */
  private updateMeters(inputs: Float32Array[][], output: Float32Array[], length: number): void {
    if (!isSharedBuffer(this.meterSab)) {
      if (--this.meterCopyIn <= 0) {
        this.meterCopyIn = Math.max(1, Math.round(sampleRate / (30 * length)));
        try { this.port.postMessage({ type: 'meter-copy', values: this.view }); } catch { /* Port weg */ }
      }
    } else if (!this.meterSabSent) {
      this.meterSabSent = true;
      try { this.port.postMessage({ type: 'meter-sab', sab: this.meterSab }); } catch { /* Port weg */ }
    }
    // RT-AUDIT-P0-005: klassische Stereo-Meterverarbeitung
    const left = output[0] ?? new Float32Array(length);
    const right = output.length > 1 ? output[1] : left;
    this.meters.processBlock(left.subarray(0, length), right.subarray(0, length));

    // RT-AUDIT-P1-017: echte Per-Kanal-Pegel berechnen
    // inputs[0] ist der primäre Audio-Eingang mit allen seinen Kanälen (Float32Array[])
    const inputChannels = inputs[0];
    if (inputChannels) {
      const numChannels = Math.min(inputChannels.length, METER_LAYOUT.CHANNEL_PEAK_COUNT);
      for (let ch = 0; ch < numChannels; ch++) {
        const channelBuffer = inputChannels[ch];
        if (!channelBuffer) continue;

        // Peak: Maximum der absoluten Werte
        let peak = 0;
        for (let i = 0; i < length; i++) {
          const absVal = Math.abs(channelBuffer[i]);
          if (absVal > peak) peak = absVal;
        }
        this.view[METER_LAYOUT.CHANNEL_PEAK_START + ch] = peak > 1 ? 1 : peak;

        // RMS: Wurzel des Mittelwerts der quadrierten Werte
        let sumSq = 0;
        for (let i = 0; i < length; i++) {
          sumSq += channelBuffer[i] * channelBuffer[i];
        }
        const rms = Math.sqrt(sumSq / length);
        this.view[METER_LAYOUT.CHANNEL_RMS_START + ch] = rms > 1 ? 1 : rms;

        // True-Peak: Fallback auf Peak für Per-Kanal Metering
        this.view[METER_LAYOUT.CHANNEL_TRUE_PEAK_START + ch] = peak > 1 ? 1 : peak;
      }
    }

    // RT-AUDIT-P1-016: Schreibe Limiter-Gain-Reduction in den SAB
    const grL = this.engine.studio.masterMastering.limiterGainReductionDb;
    const grR = this.engine.studio.masterMastering.limiterGainReductionDb; // Same for stereo, or read per-channel if available
    // SAB Layout indices: GR_L=141, GR_R=142, GR_HOLD_L=143, GR_HOLD_R=144
    this.view[METER_LAYOUT.GR_L] = grL;
    this.view[METER_LAYOUT.GR_R] = grR;
    // Hold-Wert über ~20 ms (kein Sample-Verlust bei 60-Hz-Abfrage)
    this.view[METER_LAYOUT.GR_HOLD_L] = grL;
    this.view[METER_LAYOUT.GR_HOLD_R] = grR;

    // Driftmessung: alle 250 Blöcke die Wall-Clock gegen die Soll-Dauer prüfen.
    this.meterDriftBlocks++;
    if (this.meterDriftBlocks >= 250) {
      const now = Date.now();
      if (this.meterDriftLastMs !== 0) {
        const expectedMs = (250 * length / sampleRate) * 1000;
        if (isWorkletUnderrun(now - this.meterDriftLastMs, expectedMs)) this.meters.recordUnderrun(true);
      }
      this.meterDriftLastMs = now;
      this.meterDriftBlocks = 0;
    }
  }

  /**
   * RT-AUDIT-P1-010 (Schritt 2): wendet alle anstehenden Steuer-Datensätze an.
   * Ein Datensatz, dessen Port-Vorgänger (`portSeq`) noch nicht verarbeitet
   * sind, bleibt liegen (Reihenfolge Port → Ring bleibt erhalten). Keine
   * Allokation: vorallokierter Datensatz-Puffer + wiederverwendete Optionen.
   */
  private drainControlRing(): void {
    const ring = this.controlRing;
    if (ring === null) return;
    const rec = this.ringRecord;
    while (ring.peek(rec)) {
      if (!portSeqReached(this.portSeqSeen, rec[CONTROL_FIELD.SEQ])) return;
      ring.advance();
      this.applyControl(rec);
    }
  }

  private applyControl(rec: Float64Array): void {
    const op = rec[CONTROL_FIELD.OP];
    const a = rec[CONTROL_FIELD.A];
    if (op === CONTROL_OP.MASTER_GAIN) {
      this.engine.setMasterGain(a);
      return;
    }
    const channel = V2_CHANNELS[rec[CONTROL_FIELD.CHANNEL]];
    if (channel === undefined) return;
    switch (op) {
      case CONTROL_OP.GAIN_DB:
        this.engine.setChannelGainDb(channel, a);
        break;
      case CONTROL_OP.PAN:
        this.engine.setChannelPan(channel, a);
        break;
      case CONTROL_OP.MUTE:
        this.engine.setChannelMuted(channel, a !== 0);
        break;
      case CONTROL_OP.SYNTH_TRIGGER:
        this.engine.triggerSynth(channel, a);
        break;
      case CONTROL_OP.SAMPLE_TRIGGER: {
        const opts = this.ringSampleOptions;
        opts.rate = a;
        opts.offset = rec[CONTROL_FIELD.B];
        opts.loop = rec[CONTROL_FIELD.C] !== 0;
        opts.startSample = 0;
        this.engine.triggerSample(channel, opts);
        break;
      }
      default:
        break;
    }
  }

  /** Scratch-Puffer + Block-Array eines SFZ-Kanals, bei Bedarf einmalig angelegt. */
  private sfzScratchFor(channel: V2Channel, length: number): { buffer: Float32Array; block: Float32Array[] } {
    let entry = this.sfzScratch.get(channel);
    if (!entry || entry.buffer.length !== length) {
      entry = {
        buffer: this.allocateZeroFill(length),
        block: [],
      };
      entry.block.push(entry.buffer);
      this.sfzScratch.set(channel, entry);
    }
    return entry;
  }

  /**
   * PERF-P3-002: vergleicht `currentFrame` mit dem letzten Aufruf. Ein Sprung um
   * mehr als einen Quantum bedeutet, dass der Audio-Thread einen Block nicht
   * rechtzeitig gerendert hat (Luecke/Underrun) – gemessen mit der Audio-Uhr
   * selbst, also ohne Wall-Clock und ohne deren Quantisierungsproblem.
   *
   * Rueckgabe: Luecke in Quanten (1 = unauffaellig).
   */
  private trackFrameGap(quantumFrames: number): number {
    const frame = currentFrame;
    if (this.lastFrame < 0) {
      // Erster Block: keine Vergleichsbasis. Wichtig, weil die Messung sonst
      // beim Start eine Luecke erfinden wuerde.
      this.lastFrame = frame;
      return 1;
    }
    const delta = frame - this.lastFrame;
    this.lastFrame = frame;
    // Ruhende/zurueckspringende Uhr (Suspend, Kontext-Neustart) ist keine
    // verpasste Deadline und wird bewusst nicht als Luecke gezaehlt.
    if (delta <= 0) return 1;
    return Math.max(1, Math.round(delta / quantumFrames));
  }

  /**
   * PERF-P3-001: sammelt die Render-Zeit eines Blocks und meldet regelmaessig
   * einen Bericht an den Main-Thread. `budgetMs` ist die Echtzeit-Grenze des
   * Blocks (128 Frames / sampleRate) – `loadPct` ist damit der Anteil, den der
   * V2-Live-Pfad vom Audio-Thread belegt.
   *
   * PERF-P3-002: `gapQuanta` liefert zusaetzlich die Deadline-Treue ueber die
   * Audio-Uhr; sie ist die massgebliche Aussage, waehrend `maxMs` bei grober
   * Zeitquelle nur informativ ist.
   */
  /** TODO K1 (a): gemessene Insert-Zeiten melden – nur echte Messwerte, keine Schätzung. */
  private reportStageBudget(): void {
    const tb = this.engine.studio.processorTimeBudget;
    const msg = this.stageBudgetMsg;
    if (!tb.available) {
      if (this.stageBudgetUnavailableSent) return;
      this.stageBudgetUnavailableSent = true;
      this.port.postMessage(msg);
      return;
    }
    if (++this.stageBudgetBlocks < Math.ceil(sampleRate / 128)) return;
    this.stageBudgetBlocks = 0;
    msg.available = true;
    msg.budgetMs = tb.nodeBudgetMs;
    msg.lastMs.set(tb.lastMs);
    msg.maxMs.set(tb.maxMs);
    msg.overruns.set(tb.overruns);
    this.port.postMessage(msg);
  }

  private recordCpu(startedAt: number, gapQuanta: number): void {
    if (!this.measure) return;
    try {
      this.recordCpuUnsafe(startedAt, gapQuanta);
    } catch (e) {
      // Die Messung darf NIE den Audio-Pfad gefaehrden: einmal melden, dann aus.
      this.measure = false;
      this.port.postMessage({ type: 'cpu-error', message: String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }

  private recordCpuUnsafe(startedAt: number, gapQuanta: number): void {
    const elapsed = this.nowMs() - startedAt;
    this.blocks += 1;
    this.sumMs += elapsed;
    if (elapsed > this.maxMs) this.maxMs = elapsed;

    // PERF-P3-002: Deadline-Treue. Massgeblich – im Gegensatz zu `maxMs` aus
    // der groben Wall-Clock, die nur als Hinweis im Bericht steht.
    if (gapQuanta > this.maxGapQuanta) this.maxGapQuanta = gapQuanta;
    if (gapQuanta > 1) {
      this.missedQuanta += gapQuanta - 1;
      this.stallEvents += 1;
    }

    // Erster Block meldet sofort (Beweis, dass die Messung greift), danach
    // regelmaessig. Fehlt schon der erste Bericht, laeuft process() nicht.
    if (this.blocks !== 1 && this.blocks % V2SinkProcessor.REPORT_EVERY !== 0) return;
    this.port.postMessage({
      type: 'cpu-stats',
      blocks: this.blocks,
      avgMs: Number((this.sumMs / this.blocks).toFixed(4)),
      maxMs: Number(this.maxMs.toFixed(4)),
      budgetMs: Number(this.budgetMs.toFixed(4)),
      loadPct: Number(((this.sumMs / this.blocks / this.budgetMs) * 100).toFixed(2)),
      sampleRate,
      /** 'date' = grobe 1-ms-Auflösung (kein `performance` im Worklet-Scope). */
      timer: this.timer,
      /** PERF-P3-002: verpasste Render-Quanten (Luecken im currentFrame-Zaehler). */
      missedQuanta: this.missedQuanta,
      /** PERF-P3-002: groesste Luecke in Quanten (1 = nie eine Deadline verpasst). */
      maxGapQuanta: this.maxGapQuanta,
      /** PERF-P3-002: Anzahl der Bloecke, auf die eine Luecke folgte. */
      stallEvents: this.stallEvents,
      /** Die Render-Quantengroesse ist per Spec auf 128 Frames festgelegt. */
      quantumFrames: 128,
    });
  }
}

registerProcessor('v2-sink-processor', V2SinkProcessor);
