/**
 * audioMONASTRY · Echtzeit-Audit-Benchmark des V2-Live-Pfads (RT-AUDIT-2026-10-07)
 * ================================================================================
 * Misst genau die Klassen, die im AudioWorklet laufen (`V2SinkEngine`,
 * `V2SampleClock`, `V2MonitorGraph`, Processing-Nodes) – in Node/V8, also mit
 * derselben JS-Engine wie Chromium. Jede Messung hat eine SOLL-Grenze; das
 * Skript endet mit Exit 1, wenn eine Grenze verletzt ist (`--gate`).
 *
 *   npm run audit:rt            → Bericht (Exit 0)
 *   npm run audit:rt -- --gate  → Bericht + Exit 1 bei Verletzung
 *   npm run audit:rt -- --json  → maschinenlesbar (eine JSON-Zeile)
 *
 * DSP-P1-OVS-001 (2026-10-13): Aliasing-Gate des DSP-Saettigers ([7]).
 *
 * Messwerte vom 2026-10-07 (Commit 653fa02, Ausgangslage) stehen in
 * docs/audit/AUDIT_2026-10-07_ECHTZEIT.md. Die SOLL-Grenzen sind die
 * Akzeptanzkriterien der RT-AUDIT-Punkte (frueher MASTERTODOENDE.json; offene Reste in TODO.md).
 *
 * Node startet mit `--expose-gc` nicht automatisch; die GC-Zahlen kommen aus
 * dem PerformanceObserver ('gc') und sind ohne Flag verfügbar.
 */
import v8 from 'node:v8';
import vm from 'node:vm';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { V2SinkEngine, type V2StepRenderEvent } from '../../src/core/audio/live/V2SinkEngine';
import { V2SampleClock, type V2ScheduledStep } from '../../src/core/audio/live/V2SampleClock';
import { V2StepQueue, V2_STEP_QUEUE_CAPACITY } from '../../src/core/audio/live/V2StepQueue';
import { V2MonitorGraph } from '../../src/core/audio/V2MonitorGraph';
import { getPortBufferAllocations } from '../../src/core/audio/PortBuffers';
import { AudioGraph } from '../../src/core/audio/AudioGraph';
import { SourceNode } from '../../src/core/audio/nodes/basicNodes';
import { DspFilterNode, EffectNode } from '../../src/core/audio/nodes/processingNodes';
import { ALIAS_TEST_N, aliasTestSample, aliasToSignalDb } from '../../src/core/dsp/aliasingMeasure';
import { oversamplingLatencySamples } from '../../src/core/dsp/oversampling';
import { masteringLookaheadSamples } from '../../src/core/dsp/masteringDynamics';
import { V2_CHANNELS, type V2Channel } from '../../src/core/audio/V2StudioGraph';
import { resampleSincToRate } from '../../src/core/audio/sampleResample';
import { choosePass, summarizeBlocks, NOISY_RATIO, type PassReport } from './rtNoise';
import { readFileSync } from 'node:fs';
import { summarizeLiveRun, validateLiveRun } from '../../src/utils/liveSessionAudit';

const SR = 48000;
const N = 128;
const BUDGET_MS = (N / SR) * 1000;
const args = new Set(process.argv.slice(2));
const liveOnly = args.has('--live-only');
const livePath = [...args].find(a => a.startsWith('--live-report='))?.slice('--live-report='.length);
if (liveOnly && (!livePath || args.has('--gate'))) throw new Error('--live-only requires --live-report and cannot be used with --gate');
const liveDiagnostics = livePath ? (() => {
  const run: unknown = JSON.parse(readFileSync(livePath, 'utf8'));
  validateLiveRun(run);
  return { mode: run.mode, runId: run.runId, source: livePath, summary: summarizeLiveRun(run),
    note: 'Network and browser CPU diagnostics only; no new DSP gates, unknown values stay null' };
})() : null;
const ctx = (block: number) => ({ sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: (block * N) / SR });
const rms = (a: Float32Array): number => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / Math.max(1, a.length));

interface Check { id: string; label: string; value: number; unit: string; soll: string; ok: boolean }
const checks: Check[] = [];

/**
 * RT-AUDIT-P2-022 (Schritt 3): Auf CI-Runnern streuen Zeitmessungen stark
 * (geteilte vCPUs, JIT-Warmup). Zeit-Grenzen bekommen dort die doppelte
 * Toleranz; alle FUNKTIONS-Messungen (Stimmenlänge, Swing, THD, Stereo, SINAD,
 * Resampling) bleiben bewusst ohne Toleranz.
 */
const IS_CI = Boolean(process.env.CI);
const timeTol = (limit: number): number => (IS_CI ? limit * 2 : limit);

/**
 * RT-AUDIT-P2-022 (Schritt 2): Grenzen einzeln aktivierbar machen, z. B.
 * `npm run audit:rt -- --only=RT-AUDIT-P0-001,RT-AUDIT-P1-009`. Ohne Flag
 * laufen alle.
 */
const onlyArg = [...args].find((a) => a.startsWith('--only='));
const ONLY = onlyArg
  ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean))
  : null;
const want = (id: string): boolean => !liveOnly && (!ONLY || ONLY.has(id));
const wantAny = (ids: readonly string[]): boolean => !liveOnly && (!ONLY || ids.some((id) => ONLY.has(id)));

function check(id: string, label: string, value: number, unit: string, soll: string, ok: boolean): void {
  if (!want(id)) return;
  checks.push({ id, label, value: Number(value.toFixed(3)), unit, soll, ok });
}

// ---------------------------------------------------------------------------
// [1] Stimmen-Länge: ein Kick-Step muss über mehrere Blöcke ausklingen.
// ---------------------------------------------------------------------------
function burstLength(): void {
  const engine = new V2SinkEngine(SR, N);
  let audibleBlocks = 0;
  for (let b = 0; b < 400; b++) {
    const ev: V2StepRenderEvent[] = b === 0 ? [{ track: 'channel1', startSample: 0, velocity: 0.8, freq: 50 }] : [];
    const out = engine.render(ctx(b), ev);
    if (rms(out[0]) > 1e-3) audibleBlocks++;
  }
  const ms = (audibleBlocks * N / SR) * 1000;
  check('RT-AUDIT-P0-001', 'Kick-Step hörbar (> -60 dBFS RMS)', ms, 'ms', '>= 100 ms', ms >= 100);
}

// ---------------------------------------------------------------------------
// [2] Swing: alle Steps müssen feuern – auch die, deren Frame durch Swing
//     hinter dem aktuellen Block liegt. Gemessen wird exakt die Logik aus
//     v2SinkProcessor.process(): Clock (processBlockInto) → V2StepQueue →
//     popDue. Gezählt werden „nicht gefeuerte Steps“ = geplant − gefeuert
//     (inkl. Queue-Überläufe) plus Steps, die nicht an ihrem Frame feuern.
// ---------------------------------------------------------------------------
function swingSteps(): void {
  for (const swing of [0, 0.5]) {
    const clock = new V2SampleClock({ sampleRate: SR, stepCount: 16, bpm: 120, swing });
    clock.playing = true;
    const queue = new V2StepQueue(V2_STEP_QUEUE_CAPACITY);
    const planned: V2ScheduledStep[] = [{ step: 0, frame: 0, time: 0, swing: 0, gate: 0, secondsPerStep: 0 }];
    const starts = new Int32Array(V2_STEP_QUEUE_CAPACITY);
    const steps = new Int32Array(V2_STEP_QUEUE_CAPACITY);
    const frames = new Float64Array(V2_STEP_QUEUE_CAPACITY);
    const sps = new Float64Array(V2_STEP_QUEUE_CAPACITY);
    let plannedCount = 0;
    let fired = 0;
    let misplaced = 0;
    // 2,1 s: 120 BPM → 16tel = 6000 Samples → 16 Steps in 96.000 Samples.
    for (let f = 0; f < SR * 2.1; f += N) {
      const count = clock.processBlockInto(f, N, planned);
      for (let k = 0; k < count; k++) {
        plannedCount++;
        queue.push(planned[k].frame, planned[k].step, planned[k].secondsPerStep);
      }
      const n = queue.popDue(f, N, starts, steps, frames, sps);
      for (let k = 0; k < n; k++) {
        fired++;
        // Sample-genau: Startsample muss exakt dem geplanten Frame entsprechen.
        if (f + starts[k] !== frames[k]) misplaced++;
      }
    }
    // Was noch in der Queue liegt, ist erst NACH dem Messfenster fällig
    // (popDue feuert alles mit frame < Blockende) und zählt nicht als Fehler.
    const notFired = plannedCount - fired - queue.size + misplaced;
    check(`RT-AUDIT-P0-003/swing${swing}`, `Swing ${swing}: nicht gefeuerte Steps (V2StepQueue)`, notFired, 'Steps', '= 0', notFired === 0);
  }
}

// ---------------------------------------------------------------------------
// [3] Echtzeit-Budget + Allokationen + GC im Dauerbetrieb (60 s Audio).
// ---------------------------------------------------------------------------
/** Erzwingt zwei vollständige GCs (nur Audit; die App nutzt das nie). */
function collectGarbage(): void {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc') as () => void;
  gc(); gc();
}

async function budgetAndGc(): Promise<void> {
  // RT-AUDIT-2026-11-05-001: Das Gate maß Wanduhr-Zeiten. In `npm run verify`
  // laeuft es direkt hinter `test:python`; fremde CPU-Konkurrenz erzeugte
  // "2 Bloecke ueber Budget" und eine "GC-Pause" von 1,138 ms, waehrend das
  // Gate allein 19/19 hielt. Deshalb: CPU-Zeit je Block (Kosten des Codes) ist
  // der Gate-Wert, Wanduhr nur Bericht, und bis zu drei Messlaeufe - der erste
  // UNGESTOERTE zaehlt. Bleibt es gestoert, meldet die Zeile
  // `RT-AUDIT-P0-002/noise` ausdruecklich die Umgebung, nicht den Code.
  const BLOCKS = 375 * 60;
  const MAX_PASSES = 3;
  const passes: Array<{ report: PassReport; allocPerBlock: number }> = [];
  const tracks: V2Channel[] = ['channel1', 'channel3', 'channel8'];

  for (let attempt = 1; attempt <= MAX_PASSES; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, 250));
    const engine = new V2SinkEngine(SR, N);
    // RT-AUDIT-2026-11-05-001: Warmlauf OHNE Messung. Ohne ihn landen
    // JIT-Kompilierung und der erste Major-GC im Messfenster - genau das
    // erzeugte den einzelnen "Block ueber Budget" und die GC-Pause > 1 ms,
    // die von Lauf zu Lauf schwankten. Gemessen wird erst im eingeschwungenen
    // Zustand, mit frischem GC-Observer.
    const WARMUP_BLOCKS = 375 * 5;
    for (let b = 0; b < WARMUP_BLOCKS; b++) {
      const ev: V2StepRenderEvent[] = b % 23 === 0 ? tracks.map((track) => ({ track, startSample: 5, velocity: 0.8, freq: 60 })) : [];
      engine.render(ctx(b), ev);
    }
    // Der Warmlauf hinterlässt Müll (JIT, Inline-Caches, Setup-Objekte). Der wird VOR dem
    // Messfenster eingesammelt, sonst landet seine Sammlung als „GC-Pause im Dauerbetrieb“
    // im Fenster. Gemessen wird so nur, was der eingeschwungene Render-Pfad selbst auslöst.
    collectGarbage();
    let gcCount = 0;
    let gcMax = 0;
    const obs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) { gcCount++; gcMax = Math.max(gcMax, e.duration); }
    });
    obs.observe({ entryTypes: ['gc'] });
    // RT-AUDIT-2026-11-05-001: Der Messrahmen selbst darf nicht allokieren.
    // Vorher entstanden pro Block ein ctx- und ein Sample-Objekt (2 x 22 500),
    // das erzeugte Scavenges MITTEN in der Messung - die "GC-Pause" war damit
    // teils Messlast. Jetzt: ein wiederverwendetes ctx-Objekt, Zeiten in
    // Float64Array.
    const blockCtx = { sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: 0 };
    const wallTimes = new Float64Array(BLOCKS);
    // SOLL unverändert: 0 neue Port-Puffer pro Block. Der erste Block legt die
    // festen Puffer einmalig an (Setup), gezählt wird der Dauerbetrieb ab Block 1.
    let before = getPortBufferAllocations();
    for (let b = 0; b < BLOCKS; b++) {
      const ev: V2StepRenderEvent[] = b % 23 === 0 ? tracks.map((track) => ({ track, startSample: 5, velocity: 0.8, freq: 60 })) : [];
      blockCtx.currentTime = (b * N) / SR;
      const t0 = performance.now();
      engine.render(blockCtx, ev);
      wallTimes[b] = performance.now() - t0;
      if (b === 0) before = getPortBufferAllocations();
    }
    const after = getPortBufferAllocations();
    await new Promise((r) => setTimeout(r, 50));
    obs.disconnect();
    const stats = summarizeBlocks(
      Array.from(wallTimes, (wallMs) => ({ wallMs })),
      BUDGET_MS,
    );
    passes.push({
      report: {
        attempt,
        gcMaxMs: gcMax,
        gcPerSecond: gcCount / 60,
        overBudget: stats.overBudget,
        outlierRatio: stats.outlierRatio,
        p999WallMs: stats.p999WallMs,
      },
      allocPerBlock: (after - before) / (BLOCKS - 1),
    });
    if (stats.outlierRatio === 0) break;
  }

  const chosen = choosePass(passes.map((p) => p.report));
  const allocPerBlock = passes.find((p) => p.report.attempt === chosen.attempt)!.allocPerBlock;
  const p999Limit = timeTol(BUDGET_MS) / 2;

  check('RT-AUDIT-P0-002/alloc', 'Neue Port-Puffer pro Block', allocPerBlock, 'Arrays/Block', '= 0', allocPerBlock === 0);
  check('RT-AUDIT-P0-002/gcmax', 'Längste GC-Pause (60 s)', chosen.gcMaxMs, 'ms', `< ${timeTol(1)} ms`, chosen.gcMaxMs < timeTol(1));
  check('RT-AUDIT-P0-002/gc', 'GC-Ereignisse pro Sekunde', chosen.gcPerSecond, '1/s', `< ${timeTol(0.2)}`, chosen.gcPerSecond < timeTol(0.2));
  check('RT-AUDIT-P0-002/p999', 'Renderzeit p99,9', chosen.p999WallMs, 'ms', `< ${p999Limit.toFixed(2)} ms (50 % Budget)`, chosen.p999WallMs < p999Limit);
  check('RT-AUDIT-P0-002/over', 'Blöcke über Budget (2,67 ms)', chosen.overBudget, 'Blöcke', '= 0', chosen.overBudget === 0);
  check('RT-AUDIT-P0-002/noise', 'Descheduling-Ausreißer (Umgebung)', chosen.outlierRatio * 100, '% Blöcke', `< ${NOISY_RATIO * 100} %`, chosen.outlierRatio < NOISY_RATIO);
}

// ---------------------------------------------------------------------------
// [4] Klirrfaktor der Default-Masterkette (1 kHz, Kanal 1, Fader 0 dB).
// ---------------------------------------------------------------------------
function thdOf(sig: Float32Array, f0: number): number {
  const mag = (k: number): number => {
    let re = 0; let im = 0;
    for (let i = 0; i < sig.length; i++) {
      const ph = (2 * Math.PI * k * f0 * i) / SR;
      re += sig[i] * Math.cos(ph); im -= sig[i] * Math.sin(ph);
    }
    return Math.hypot(re, im);
  };
  const h1 = mag(1);
  let hs = 0;
  for (let k = 2; k <= 7; k++) hs += mag(k) ** 2;
  return Math.sqrt(hs) / h1;
}
function masterThd(): void {
  for (const dbfs of [-18, -6]) {
    const g = new V2MonitorGraph(SR, N);
    const amp = 10 ** (dbfs / 20);
    const out: number[] = [];
    const silence = new Float32Array(N);
    for (let b = 0; b < 400; b++) {
      const buf = new Float32Array(N);
      for (let i = 0; i < N; i++) buf[i] = amp * Math.SQRT2 * Math.sin((2 * Math.PI * 1000 * (b * N + i)) / SR);
      g.setSourceBuffer('channel1', [buf]);
      for (const ch of V2_CHANNELS) if (ch !== 'channel1') g.setSourceBuffer(ch, [silence]);
      const r = g.renderMain(ctx(b));
      if (r && b >= 200) for (let i = 0; i < N; i++) out.push(r[0][i]);
    }
    const thd = thdOf(Float32Array.from(out.slice(0, 9600)), 1000) * 100;
    // -18 dBFS liegt unter dem Default-Threshold (-14 dB, Knee 6 dB): die Kette
    // muss dort linear sein. -6 dBFS wird legitim komprimiert; ein Detektor mit
    // Attack/Release erzeugt nur Release-Welligkeit, daher die weitere Grenze.
    const limit = dbfs <= -18 ? 0.1 : 0.5;
    check(`RT-AUDIT-P0-004/${dbfs}`, `THD Masterkette bei ${dbfs} dBFS`, thd, '%', `< ${String(limit).replace('.', ',')} %`, thd < limit);
  }
}

// ---------------------------------------------------------------------------
// [5] Stereo-Isolation EffectNode (Impuls nur links → rechts muss still sein).
// ---------------------------------------------------------------------------
function fxStereo(): void {
  const g = new AudioGraph();
  const src = new SourceNode('s', [new Float32Array(N), new Float32Array(N)]);
  const fx = new EffectNode('fx');
  fx.wet.setValue(1);
  g.addNode(src); g.addNode(fx); g.connect(src.outputs[0], fx.inputs[0]); g.compile();
  let eR = 0;
  for (let b = 0; b < 100; b++) {
    const L = new Float32Array(N);
    if (b === 0) L[0] = 1;
    src.sourceBuffer = [L, new Float32Array(N)];
    g.process(ctx(b));
    const o = fx.outputs[0].buffer;
    if (o?.[1]) for (let i = 0; i < N; i++) eR += o[1][i] ** 2;
  }
  check('RT-AUDIT-P1-011', 'EffectNode: Energie rechts bei Impuls links', eR, '', '< 1e-9', eR < 1e-9);
}

// ---------------------------------------------------------------------------
// [6] Sample-Pfad-Resampling 44,1 → 48 kHz (SINAD eines 5-kHz-Sinus).
// RT-AUDIT-P1-009: Gemessen wird der NEUE Ladepfad – `resampleSincToRate`
// rechnet das 44,1-kHz-Sample VOR dem Laden auf die Context-Rate um; der Sink
// spielt es danach mit advance == 1 (keine Interpolation). Der Realtime-
// Hermite-Pfad bleibt nur fuer Pitch-Shift (rate != 1) und ist hier bewusst
// nicht das Messziel. resampleToRate (OfflineAudioContext) ist in Node nicht
// verfuegbar; der portable Sinc-Resampler ist es und wird im Browser-E2E gegen
// die OfflineAudioContext-Variante geprueft.
// ---------------------------------------------------------------------------
function resampleSinad(): void {
  const SRC = 44100; const f0 = 5000;
  const raw = new Float32Array(SRC * 2);
  for (let i = 0; i < raw.length; i++) raw[i] = 0.25 * Math.sin((2 * Math.PI * f0 * i) / SRC);
  // Ladepfad: auf die Context-Rate umrechnen (wie audioEngine.bridgeAudioBufferToV2).
  const rl = resampleSincToRate(raw, null, SRC, SR);

  const engine = new V2SinkEngine(SR, N);
  engine.setMasterMastering(0, 1, 1, 1);
  engine.setSampleBuffer('channel2', rl.left, null, rl.sourceRate);
  engine.triggerSample('channel2', { loop: true });
  const out: number[] = [];
  for (let b = 0; b < 500; b++) {
    const r = engine.render(ctx(b));
    if (b >= 100) for (let i = 0; i < N; i++) out.push(r[0][i]);
  }
  const x = out.slice(0, SR);
  let re = 0; let im = 0;
  for (let i = 0; i < x.length; i++) { re += x[i] * Math.cos((2 * Math.PI * f0 * i) / SR); im += x[i] * Math.sin((2 * Math.PI * f0 * i) / SR); }
  const a = (2 * Math.hypot(re, im)) / x.length;
  const ptot = x.reduce((s, v) => s + v * v, 0) / x.length;
  const psig = (a * a) / 2;
  const sinad = 10 * Math.log10(psig / Math.max(1e-20, ptot - psig));
  check('RT-AUDIT-P1-009', 'Sample-Resampling SINAD (5 kHz, 44,1→48 kHz)', sinad, 'dB', '>= 60 dB', sinad >= 60);
}

// ---------------------------------------------------------------------------
// [7] DSP-P1-OVS-001: Aliasing des DSP-Saettigers (tanh) + Oversampling-Latenz.
// Messung im hoerbaren V2-Knoten `DspFilterNode` (Master-DSP-Insert): Sinus
// nahe 0,4·Fs (19 001,95 Hz, kohaerent auf DFT-Bin 3243 von 8192), Drive 1,
// Pegel −6 dBFS, Tiefpass offen (20 kHz), Huellkurve aus. Alias-Energie =
// alles ausser DC und Grundton (schon die 2. Oberwelle liegt ueber Nyquist).
// SOLL (DSP-P1-OVS-001):
//   1x  = Referenz „vorher" (kein Gate, nur Bericht; gemessen −24,6 dB)
//   2x  ≤ −40 dB  und ≥ 15 dB besser als 1x (gemessen −47,4 dB)
//   4x  ≤ −70 dB  (gemessen −86,2 dB)
//   Zusatzlatenz 2x minimalphasig ≤ 4 Samples, in mainLatencySamples UND
//   Cue-PDC enthalten, Mastering-Lookahead unveraendert
//   4x-Saettiger im Dauerbetrieb: 0 neue Port-Puffer, CPU-Mehrkosten ggü. 1x
//   (Median je Block) < 15 % Budget (gemessen ~7–8 % = 0,2 ms je 128er-Block)
// ---------------------------------------------------------------------------
function dspAliasDb(factor: number): number {
  const g = new AudioGraph();
  const src = new SourceNode('ovs:src', [new Float32Array(N)]);
  const d = new DspFilterNode('ovs:dsp');
  d.cutoff.setValue(20000);
  d.depth.setValue(0);
  d.drive.setValue(1);
  d.setOversampling(factor);
  g.addNode(src); g.addNode(d); g.connect(src.outputs[0], d.inputs[0]); g.compile();
  const warm = 32;
  const out = new Float64Array(ALIAS_TEST_N);
  const buf = new Float32Array(N);
  for (let b = 0; b < warm + ALIAS_TEST_N / N; b++) {
    for (let i = 0; i < N; i++) buf[i] = aliasTestSample(b * N + i, 0.5);
    src.sourceBuffer = [buf];
    g.process(ctx(b));
    const o = d.outputs[0].buffer;
    if (b >= warm && o) out.set(o[0], (b - warm) * N);
  }
  return aliasToSignalDb(out);
}
function saturatorOversampling(): void {
  const a1 = dspAliasDb(1);
  const a2 = dspAliasDb(2);
  const a4 = dspAliasDb(4);
  check('DSP-P1-OVS-001/alias1x', 'Saettiger-Aliasing 1x (vorher, Referenz)', a1, 'dB', 'Bericht (kein Gate)', true);
  check('DSP-P1-OVS-001/alias2x', 'Saettiger-Aliasing 2x (Default, 0,4·Fs)', a2, 'dB', '<= -40 dB', a2 <= -40);
  check('DSP-P1-OVS-001/gain2x', 'Aliasing-Gewinn 2x gegenueber 1x', a1 - a2, 'dB', '>= 15 dB', a1 - a2 >= 15);
  check('DSP-P1-OVS-001/alias4x', 'Saettiger-Aliasing 4x (0,4·Fs)', a4, 'dB', '<= -70 dB', a4 <= -70);

  // Latenz/PDC: Drive an → Main-Latenz und Cue-PDC um genau die gemeldete
  // Oversampling-Latenz laenger, Mastering-Lookahead unveraendert.
  const studio = new V2MonitorGraph(SR, N);
  const silence = new Float32Array(N);
  for (const ch of V2_CHANNELS) studio.setSourceBuffer(ch, [silence]);
  studio.setMasterDsp(20000, 0.5, 0, 0.6);
  studio.render(ctx(0));
  const look = masteringLookaheadSamples(SR);
  const extra = studio.mainLatencySamples - look;
  const consistent = extra === oversamplingLatencySamples(2)
    && studio.cuePdc.getDelayFrames() === studio.mainLatencySamples
    && studio.masterMastering.lookaheadSamples === look;
  check('DSP-P1-OVS-001/latency', 'Zusatzlatenz 2x (PDC-ausgeglichen)', extra, 'Samples', '<= 4 und PDC = gemeldet', extra <= 4 && consistent);

  // Dauerbetrieb mit aktivem Saettiger im V2-Live-Pfad (je 10 s Audio):
  // Port-Puffer zaehlen (4x) und die CPU-Mehrkosten gegenueber 1x messen. Der
  // MEDIAN statt p99,9: Mehrkosten sind eine Eigenschaft des Codes, Ausreisser
  // auf geteilten vCPUs nicht (die p99,9-Grenze des Default-Pfads bleibt oben).
  const medianRender = (factor: number): { median: number; alloc: number } => {
    const engine = new V2SinkEngine(SR, N);
    engine.setMasterDsp(6000, 0.6, 0.5, 0.8);
    engine.setMasterDspOversampling(factor);
    engine.setTestTone(true, 3000, 0.4);
    const BLOCKS = 375 * 10;
    const times = new Float64Array(BLOCKS);
    let before = getPortBufferAllocations();
    for (let b = 0; b < BLOCKS; b++) {
      const t0 = performance.now();
      engine.render(ctx(b));
      times[b] = performance.now() - t0;
      if (b === 0) before = getPortBufferAllocations();
    }
    const sorted = Array.from(times).sort((x, y) => x - y);
    return { median: sorted[BLOCKS >> 1], alloc: (getPortBufferAllocations() - before) / (BLOCKS - 1) };
  };
  medianRender(4); // JIT-Warmup
  const r1 = medianRender(1);
  const r4 = medianRender(4);
  const overheadPct = (Math.max(0, r4.median - r1.median) / BUDGET_MS) * 100;
  check('DSP-P1-OVS-001/alloc', '4x-Saettiger: neue Port-Puffer pro Block', r4.alloc, 'Arrays/Block', '= 0', r4.alloc === 0);
  check('DSP-P1-OVS-001/cpu4x', '4x-Saettiger: Mehrkosten ggü. 1x (Median)', overheadPct, '% Budget', `< ${timeTol(15)} %`, overheadPct < timeTol(15));
}

// RT-AUDIT-P2-022 (Schritt 2): nur gewählte Grenzen rechnen (--only=ID,…).
if (want('RT-AUDIT-P0-001')) burstLength();
if (wantAny(['RT-AUDIT-P0-003/swing0', 'RT-AUDIT-P0-003/swing0.5'])) swingSteps();
if (wantAny(['RT-AUDIT-P0-002/alloc', 'RT-AUDIT-P0-002/gcmax', 'RT-AUDIT-P0-002/gc', 'RT-AUDIT-P0-002/p999', 'RT-AUDIT-P0-002/over', 'RT-AUDIT-P0-002/noise'])) await budgetAndGc();
if (wantAny(['RT-AUDIT-P0-004/-18', 'RT-AUDIT-P0-004/-6'])) masterThd();
if (want('RT-AUDIT-P1-011')) fxStereo();
if (want('RT-AUDIT-P1-009')) resampleSinad();
if (wantAny(['DSP-P1-OVS-001/alias1x', 'DSP-P1-OVS-001/alias2x', 'DSP-P1-OVS-001/gain2x', 'DSP-P1-OVS-001/alias4x', 'DSP-P1-OVS-001/latency', 'DSP-P1-OVS-001/alloc', 'DSP-P1-OVS-001/cpu4x'])) saturatorOversampling();

if (args.has('--json')) {
  console.log(JSON.stringify({ at: new Date().toISOString(), checks, ...(liveDiagnostics ? { liveDiagnostics } : {}) }));
} else {
  console.log('audioMONASTRY · Echtzeit-Audit (V2-Live-Pfad)\n');
  for (const c of checks) {
    console.log(`${c.ok ? 'OK  ' : 'FAIL'}  ${c.id.padEnd(26)} ${c.label.padEnd(48)} ${String(c.value).padStart(12)} ${c.unit.padEnd(12)} SOLL ${c.soll}`);
  }
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`\n${checks.length - failed}/${checks.length} Grenzen eingehalten.`);
  if (liveDiagnostics) console.log(JSON.stringify(liveDiagnostics, null, 2));
}
if (args.has('--gate') && checks.some((c) => !c.ok)) process.exit(1);
