/**
 * KI-Simulation (Vast aus): versteht freie Sprache, misst echtes Audio, erfindet nichts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createSimulationEngine } from '../server/aiSimulation';
import { __resetAiGate, setAiOperatingMode } from '../src/core/ai/aiGate';
import { requestDawPlan } from '../src/core/ai/clientDawExecutor';
import { DawExecutor, validateExecutorOutput, type ExecutorCommand } from '../src/core/ai/dawExecutor';
import { LlmRouter } from '../src/core/ai/LlmRouter';
import { MoaAgent } from '../src/core/ai/MoaAgent';
import { EXECUTOR_EVAL_SET } from '../src/core/ai/orchestrator/executorEvalSet';
import { ProviderRouter } from '../src/core/ai/orchestrator/providerRouter';
import { BLIND_EVAL_SET } from './fixtures/blindEvalSet';
import { germanNumber } from '../src/core/ai/simulation/commandUnderstanding';
import { FREEFORM_EVAL_SET } from './fixtures/freeformEvalSet';
import { registerSimulationEngine } from '../src/core/ai/simulation/simulationEngine';

const engine = createSimulationEngine();
const HOLDOUT = JSON.parse(readFileSync('scripts/production/executor-holdout-cases.json', 'utf8')) as Array<{ task: string; expected: ExecutorCommand[] }>;

const plain = (commands: readonly ExecutorCommand[]) => JSON.stringify(commands.map((c) => [c.pluginId, c.command]));
function misses(cases: readonly { task: string; expected: readonly ExecutorCommand[] | null }[]) {
  const wrong: string[] = [], asked: string[] = [];
  for (const { task, expected } of cases) {
    const result = engine.understand(task);
    if (result.ok) {
      expect(validateExecutorOutput(JSON.stringify({ commands: result.commands })).ok, task).toBe(true);
      if (!expected || plain(result.commands) !== plain(expected)) wrong.push(task);
    } else if (expected) asked.push(task);
  }
  return { wrong, asked };
}

/** Kick im Tempo plus Dreiklang als 16-Bit-WAV. */
function wav(bpm: number, chord: readonly number[], seconds = 20, level = 0.5): string {
  const rate = 22_050, n = rate * seconds, bytes = Buffer.alloc(44 + n * 2), beat = (60 / bpm) * rate;
  bytes.write('RIFF', 0); bytes.writeUInt32LE(36 + n * 2, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate, since = (i % beat) / rate;
    const tone = chord.reduce((sum, f) => sum + Math.sin(2 * Math.PI * f * t), 0) / Math.max(1, chord.length);
    bytes.writeInt16LE(Math.round(32_000 * level * (0.35 * tone + 0.65 * Math.exp(-since * 35) * Math.sin(2 * Math.PI * 60 * since))), 44 + i * 2);
  }
  return bytes.toString('base64');
}

beforeEach(() => { __resetAiGate(); registerSimulationEngine(engine); setAiOperatingMode('pseudo-gpu', { source: 'test' }); });
afterEach(() => { registerSimulationEngine(null); __resetAiGate(); vi.unstubAllGlobals(); });

describe('Befehlsverständnis', () => {
  it('trifft alle abgestimmten Sätze', () => {
    for (const set of [EXECUTOR_EVAL_SET, HOLDOUT, FREEFORM_EVAL_SET]) expect(misses(set)).toEqual({ wrong: [], asked: [] });
  });

  it('Blindsatz: mindestens 90 % richtig, höchstens ein falscher Befehl', () => {
    // Erster Lauf am 22.12.2026: 36 von 40, ein falscher („Cut the playback“), drei Rückfragen.
    const { wrong, asked } = misses(BLIND_EVAL_SET);
    expect(wrong.length).toBeLessThanOrEqual(1);
    expect(wrong.length + asked.length).toBeLessThanOrEqual(4);
  });

  it('versteht die Mastering-Kette von masterMONK und dspMONK', () => {
    const cases: Array<[string, string, string]> = [
      ['Schalte den Kompressor ein', 'master', 'stage_on(comp)'], ['Multiband-Kompressor aus', 'master', 'stage_off(mb)'],
      ['Turn on the saturation', 'master', 'stage_on(sat)'], ['dsp Limiter an', 'dsp', 'stage_on(limiter)'],
      ['Kompressor Threshold auf minus achtzehn dB', 'master', 'stage_set(comp.threshold, -18)'], ['Kompressor Ratio 4:1', 'master', 'stage_set(comp.ratio, 4)'],
      ['Stereobreite auf 120 %', 'master', 'stage_set(stereo.width, 1.2)'], ['Sättigung Drive 4 dB', 'master', 'stage_set(sat.drive, 4)'],
      ['dsp Limiter Ceiling auf -1,5 dB', 'dsp', 'stage_set(limiter.ceiling, -1.5)'], ['Im masterMONK die Höhen um 2 dB anheben', 'master', 'eq_shift(13-15, 2)'],
      ['Mastering-EQ an', 'master', 'stage_on(eq)'], ['Bass 2 dB anheben', 'eq', 'shift_gain(1-3, 2)'],
    ];
    expect(misses(cases.map(([task, pluginId, command]) => ({ task, expected: [{ pluginId, command }] })))).toEqual({ wrong: [], asked: [] });
    for (const [task, hint] of [['Limiter aus', 'dspMONK'], ['Kompressor auf 5', 'Regler'], ['Kompressor Ratio 40', '1 bis 10'], ['Stereobreite 3', 'Prozent'], ['Kompressor', 'tun']]) {
      const result = engine.understand(task);
      expect(!result.ok && result.question, task).toContain(hint);
    }
  });

  it('fragt bei fehlendem oder unmöglichem Wert nach statt zu raten', () => {
    for (const [task, hint] of [['Mach es lauter', 'dB'], ['Ändere das Tempo', 'BPM'], ['Tempo 900', 'BPM']]) {
      const result = engine.understand(task);
      expect(result).toMatchObject({ ok: false });
      expect(!result.ok && result.question).toContain(hint);
    }
  });

  it('liest deutsche Zahlwörter', () => {
    expect(['hundertachtundzwanzig', 'zwölf', 'neunundneunzig', 'zweihundert', 'zweihundertfünf', 'ein', 'kick'].map(germanNumber)).toEqual([128, 12, 99, 200, 205, null, null]);
  });
});

describe('Einbindung', () => {
  it('Executor und Agent bekommen den Befehl aus der Simulation, ohne Netz', async () => {
    const net = vi.fn(); vi.stubGlobal('fetch', net);
    const router = new LlmRouter();
    const result = await new DawExecutor((r) => router.complete(r)).run('Geh auf hundertachtundzwanzig BPM');
    expect(result).toMatchObject({ ok: true, provider: 'simulation', attempts: 1, commands: [{ pluginId: 'transport', command: 'set_tempo(128)' }] });
    const agent = new MoaAgent((r) => router.complete(r));
    expect((await agent.plan('Mach den Bass fetter')).steps).toMatchObject([{ pluginId: 'eq', command: 'shift_gain(1-3, 2)' }]);
    expect(net).not.toHaveBeenCalled();
  });

  it('eine Rückfrage kommt im Klartext bis zur Oberfläche', async () => {
    const router = new LlmRouter();
    const result = await new DawExecutor((r) => router.complete(r)).run('Mach es lauter');
    expect(result.ok).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(result), { status: 422 })));
    await expect(requestDawPlan('Mach es lauter')).rejects.toThrow(/Auf wie viel dB/);
  });

  it('schweigt, sobald die KI eingeschaltet ist', async () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    const understand = vi.spyOn(engine, 'understand');
    const router = new LlmRouter();
    await router.complete({ prompt: 'x', task: 'Tempo 128', complexity: 'simple', timeoutMs: 50 }).catch(() => undefined);
    expect(understand).not.toHaveBeenCalled();
    understand.mockRestore();
  });
});

describe('Audio-Messung statt Festwerte', () => {
  const run = (task: 'audio.analyze' | 'audio.classify' | 'audio.understand' | 'audio.master' | 'audio.embed' | 'audio.diarize', input: unknown) => {
    const provider = new ProviderRouter().candidates(task)[0];
    expect(provider.id).toBe('pseudoGpu');
    return provider.run(task, 'x', input) as Promise<Record<string, unknown>>;
  };

  it('misst Tempo, Tonart und Lautheit einer bekannten Datei', async () => {
    const result = await run('audio.analyze', { audioBase64: wav(124, [220, 261.63, 329.63]) });
    expect(Math.abs((result.bpm as number) - 124)).toBeLessThan(2);
    expect(result).toMatchObject({ status: 'success', key: 'Am', camelot: '8A', simulated: true });
    expect(result.loudnessLufs).toBeLessThan(-10);
    expect(result.peakDbfs).toBeLessThan(-5);
    expect(result.latencyMs).toBeLessThan(60_000);
    const other = await run('audio.analyze', { audioBase64: wav(96, [261.63, 329.63, 392]) });
    expect(Math.abs((other.bpm as number) - 96)).toBeLessThan(2);
    expect(other.key).toBe('C');
  }, 60_000);

  it('nennt kein Tempo, wo keines ist', async () => {
    const rate = 22_050, bytes = Buffer.from(wav(120, [440], 8), 'base64');
    for (let i = 0; i < rate * 8; i++) bytes.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * 220 * i) / rate)), 44 + i * 2);
    expect((await run('audio.analyze', { audioBase64: bytes.toString('base64') })).bpm).toBeNull();
  }, 60_000);

  it('Lautheit folgt dem Pegel', async () => {
    const loud = await run('audio.analyze', { audio: wav(120, [440], 5, 0.8) });
    const quiet = await run('audio.analyze', { audio: wav(120, [440], 5, 0.08) });
    expect((loud.loudnessLufs as number) - (quiet.loudnessLufs as number)).toBeCloseTo(20, 0);
  }, 60_000);

  it('meldet kaputtes, stilles und fehlendes Audio als Fehler', async () => {
    await expect(run('audio.analyze', { audioBase64: Buffer.alloc(5000, 7).toString('base64') })).rejects.toThrow(/nicht lesbar/);
    await expect(run('audio.classify', { audioBase64: wav(120, [440], 3, 0) })).rejects.toThrow(/still/);
    await expect(run('audio.understand', {})).rejects.toThrow(/audio fehlt/);
  }, 60_000);

  it('gibt nichts als Erfolg aus, was nur die GPU kann', async () => {
    for (const task of ['audio.master', 'audio.embed', 'audio.diarize'] as const) expect(await run(task, { audioBase64: 'AAAA' })).toMatchObject({ status: 'unavailable' });
  });
});
