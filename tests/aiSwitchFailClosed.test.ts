// @vitest-environment node
/**
 * KI-Schalter und Fail-closed an der Auftragskante (Verkabelungslauf 2026-12-29).
 * Befunde gegen die Ersatz-Flotte: nach „KI aus“ gingen wartende Aufträge trotzdem an die Pods, bei „KI aus“ meldete
 * `/api/ai/orchestrate` den Eingabetext als erledigten Auftrag, und fünf Nutzerfehler sperrten eine Rolle für alle.
 * Echte Module (Gate, Wecken, Warteschlange, Provider, Router); nur `fetch` ist ersetzt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetAiGate, setAiOperatingMode, setVisualsSource, type AiOperatingMode } from '../src/core/ai/aiGate';
import { LlmRouter } from '../src/core/ai/LlmRouter';
import { __resetPodHealth } from '../src/core/ai/orchestrator/podHealthMonitor';
import { __resetPodQueues } from '../src/core/ai/orchestrator/podJobQueue';
import { __resetPodRoleRouting, setPodRouteSetting } from '../src/core/ai/orchestrator/podRoleRouting';
import { POD_ROLE_IDS } from '../src/core/ai/orchestrator/podRouting';
import { __resetPodStartTriggers, onSessionStartPods, onVisualsSwitchedOn, podStartTriggerStatus } from '../src/core/ai/orchestrator/podStartTriggers';
import { ProviderRouter } from '../src/core/ai/orchestrator/providerRouter';
import { AiProviderError } from '../src/core/ai/orchestrator/types';
import { upstreamFailure } from '../src/core/ai/upstreamErrors';

let ready = true;
/** Aufträge, die einen Pod wirklich erreicht haben (`task:model`). */
let jobs: string[] = [];
let answer: () => Promise<unknown>;

const ok = { status: 'success', result: { audioBase64: 'UklGRg==' } };
const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value, code: 'OK' }), (error: { code?: string }) => ({ value: null, code: error.code ?? String(error) }));
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { interval: 5 });

beforeEach(() => {
  __resetAiGate(); __resetPodHealth(); __resetPodQueues(); __resetPodRoleRouting(); __resetPodStartTriggers();
  ready = true; jobs = []; answer = async () => ok;
  vi.stubEnv('AI_GPU_PROVIDER', 'vast');
  vi.stubEnv('AI_FLEET_MODE', 'pods');
  vi.stubEnv('AI_POD_TOKEN', 'q'.repeat(40));
  vi.stubEnv('AI_POD_READY_POLL_MS', '10');
  vi.stubEnv('VAST_POLL_INITIAL_MS', '0');
  vi.stubEnv('VAST_BRAIN_OPENAI_URL', '');
  for (const pod of POD_ROLE_IDS) {
    const name = pod.toUpperCase().replace(/-/g, '_');
    vi.stubEnv(`VAST_POD_URL_${name}`, `https://${pod}.example`);
    vi.stubEnv(`VAST_POD_EUR_PER_HOUR_${name}`, '0.5');
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/ready')) return new Response('{}', { status: ready ? 200 : 503 });
    if (!/\/run(sync)?$/.test(url)) return new Response('{}');
    const { input } = JSON.parse(String(init.body)) as { input: { task: string; model: string } };
    jobs.push(`${input.task}:${input.model}`);
    const output = await Promise.race([answer(), new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error), { once: true });
    })]);
    return new Response(JSON.stringify({ id: 'job', status: 'COMPLETED', output }));
  }));
  setAiOperatingMode('on-no-visuals', { source: 'test' });
});

afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  __resetPodStartTriggers(); __resetPodRoleRouting(); __resetPodQueues(); __resetPodHealth(); __resetAiGate();
});

describe('Umschalten, während ein Auftrag wartet', () => {
  it.each<[AiOperatingMode]>([['off'], ['pseudo-gpu']])(
    '%s beim Warten auf /ready: kein Auftrag am Pod, kein offener Weckwunsch', async (mode) => {
      ready = false;
      const job = settle(new ProviderRouter().run('song', 'yue2-3b', { prompt: 'x' }));
      const pod = () => (podStartTriggerStatus().pods as Array<{ pod: string; state: string; wakeWanted: boolean }>).find((p) => p.pod === 'song');
      await until(() => pod()?.wakeWanted === true);
      setAiOperatingMode(mode, { source: 'test' });
      expect((await job).code).toBe('AI_DISABLED');
      await until(() => pod()?.state === 'blocked');
      expect(pod()).toMatchObject({ state: 'blocked', wakeWanted: false });
      ready = true;
      expect(jobs).toEqual([]);
      setAiOperatingMode('on-no-visuals', { source: 'test' });
      expect((await settle(new ProviderRouter().run('song', 'yue2-3b', { prompt: 'x' }))).code).toBe('OK');
    });

  it.each<[string, () => void, string, string]>([
    ['Not-Aus', () => { setAiOperatingMode('off', { source: 'test' }); }, 'AI_DISABLED', 'AI_DISABLED'],
    ['KI aus', () => { setAiOperatingMode('pseudo-gpu', { source: 'test' }); }, 'AI_DISABLED', 'AI_DISABLED'],
    ['Rolle aus', () => setPodRouteSetting('voice', 'off', 'test'), 'ROLE_ROUTE_OFF', 'OK'],
  ])('%s in der voice-Warteschlange: KI aus bricht auch den laufenden Auftrag ab, der wartende geht nicht mehr raus', async (_name, flip, code, runningCode) => {
    let finish = (_value: unknown) => {};
    answer = () => new Promise((resolve) => { finish = resolve; });
    const router = new ProviderRouter();
    const running = settle(router.run('tts', 'qwen3-tts-17b', { text: 'eins' }));
    await until(() => jobs.length === 1);
    const waiting = settle(router.run('tts', 'qwen3-tts-17b', { text: 'zwei' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    flip();
    // Bezahlte Arbeit endet sofort, ohne auf das Ergebnis zu warten (Betreiber 2026-12-29).
    if (runningCode !== 'OK') expect((await running).code).toBe(runningCode);
    finish(ok);
    expect((await running).code).toBe(runningCode);
    expect((await waiting).code).toBe(code);
    expect(jobs).toHaveLength(1);
  });
});

describe('Visuals laufen unabhängig von „KI aus“', () => {
  const vis = () => (podStartTriggerStatus().pods as Array<{ pod: string; state: string }>).find((p) => p.pod === 'vis');

  it('KI aus + Visuals an: nur der vis-Pod startet, alle anderen bleiben gesperrt', async () => {
    setVisualsSource(() => true);
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    const switched = await onVisualsSwitchedOn();
    expect(switched.pods).toMatchObject([{ pod: 'vis', state: 'ready' }]);
    const session = await onSessionStartPods();
    expect(session.pods.filter((p) => p.state !== 'blocked').map((p) => p.pod)).toEqual(['vis']);
    await settle(new ProviderRouter().run('song', 'yue2-3b', { prompt: 'x' })); // lokaler Ersatz, kein Pod
    expect(jobs).toEqual([]);
  });

  it('Visuals aus: der vis-Pod startet nicht mit der Session', async () => {
    setVisualsSource(() => false);
    const session = await onSessionStartPods();
    expect(session.pods.map((p) => p.pod)).not.toContain('vis');
    expect(vis()?.state).not.toBe('ready');
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    expect((await onVisualsSwitchedOn()).blocked).not.toBeNull();
  });

  it('KI aus + Visuals an ohne geprüftes Guthaben: kein bezahlter Start', async () => {
    setVisualsSource(() => true);
    vi.stubEnv('AI_START_MODE', 'ai-on');
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    ready = false;
    expect(await onVisualsSwitchedOn()).toMatchObject({ blocked: 'budget', pods: [{ pod: 'vis', startRequested: false }] });
  });
});

describe('ohne Pod gibt es im Pod-Betrieb nie ein Ersatzergebnis', () => {
  it.each(['song', 'tts', 'stem.separate', 'audio.master', 'audio.analyze'] as const)('KI aus: %s endet mit AI_DISABLED', async (task) => {
    setAiOperatingMode('off', { source: 'test' });
    expect(await settle(new ProviderRouter().run(task, 'yue2-3b', { prompt: 'x' }))).toEqual({ value: null, code: 'AI_DISABLED' });
    expect(jobs).toEqual([]);
  });

  it('KI aus ist für den Client ein eigener Grund, kein Ausfall', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const code of ['AI_DISABLED', 'POD_WAKE_AI_OFF']) {
      expect(upstreamFailure('tts', new AiProviderError('local', code, 'intern', false))).toMatchObject({ code: 'AI_DISABLED', error: 'KI ist ausgeschaltet.' });
    }
  });

  it('KI aus: der LLM-Weg nennt denselben Grund', async () => {
    setAiOperatingMode('off', { source: 'test' });
    expect((await settle(new LlmRouter().complete({ prompt: 'x', complexity: 'simple' }))).code).toBe('AI_DISABLED');
    expect((await settle(new LlmRouter().completeStream({ prompt: 'x', complexity: 'simple' }, () => {}))).code).toBe('AI_DISABLED');
  });

  it('Simulation: nicht Simulierbares und kaputte Eingaben werden Fehler statt Echo der Eingabe', async () => {
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    const router = new ProviderRouter();
    expect((await settle(router.run('stem.separate', 'bs-roformer-sw-6stem', { audioBase64: 'AAAA' }))).code).toBe('NO_PROVIDER');
    expect((await settle(router.run('audio.analyze', 'beat-this', {}))).code).toBe('INVALID_INPUT');
    expect(jobs).toEqual([]);
  });
});

describe('Nutzerfehler sperren keine Rolle', () => {
  it('unbekanntes Modell wird abgewiesen, bevor ein Pod gefragt wird', async () => {
    const router = new ProviderRouter();
    for (let i = 0; i < 6; i += 1) expect((await settle(router.run('song', 'gibts-nicht', {}))).code).toBe('INVALID_MODEL');
    expect(jobs).toEqual([]);
    expect((await settle(router.run('song', 'acestep-v15-xl-turbo', {}))).code).toBe('OK');
  });

  it('sechs abgebrochene Songs: der nächste läuft', async () => {
    const router = new ProviderRouter();
    answer = () => new Promise(() => {});
    for (let i = 0; i < 6; i += 1) {
      const abort = new AbortController();
      const job = settle(router.run('song', 'yue2-3b', { prompt: String(i) }, abort.signal));
      await until(() => jobs.length === i + 1);
      abort.abort();
      expect((await job).code).toBe('CANCELLED');
    }
    answer = async () => ok;
    expect((await settle(router.run('song', 'yue2-3b', {}))).code).toBe('OK');
  });

  it('sechs abgebrochene LLM-Aufrufe: der nächste läuft', async () => {
    const router = new LlmRouter();
    answer = () => new Promise(() => {});
    for (let i = 0; i < 6; i += 1) {
      const abort = new AbortController();
      const call = settle(router.complete({ prompt: String(i), complexity: 'simple', signal: abort.signal }));
      await until(() => jobs.length === i + 1);
      abort.abort();
      await call;
    }
    answer = async () => ({ status: 'success', result: { text: 'da' } });
    expect((await settle(router.complete({ prompt: 'x', complexity: 'simple' }))).value).toMatchObject({ text: 'da' });
  });

  it('echte Pod-Fehler öffnen den Schutzschalter weiterhin', async () => {
    const router = new ProviderRouter();
    answer = async () => ({ status: 'error', code: 'INFERENCE_FAILED', message: 'kaputt' });
    for (let i = 0; i < 6; i += 1) await settle(router.run('song', 'yue2-3b', {}));
    expect(jobs).toHaveLength(5);
  });

  it('abgelaufene Zeitlimits zählen weiter als Ausfall (hängender Pod)', async () => {
    answer = () => new Promise(() => {});
    const llm = new LlmRouter();
    for (let i = 0; i < 6; i += 1) await settle(llm.complete({ prompt: String(i), complexity: 'simple', timeoutMs: 40 }));
    expect(jobs).toHaveLength(5);
    jobs = [];
    const router = new ProviderRouter();
    for (let i = 0; i < 6; i += 1) {
      const abort = new AbortController();
      setTimeout(() => abort.abort('timeout'), 40); // so beendet AiJobRuntime einen Auftrag nach AI_JOB_TIMEOUT_MS
      await settle(router.run('song', 'yue2-3b', {}, abort.signal));
    }
    expect(jobs).toHaveLength(5);
  });

  it('Abbruch eines LLM-Auftrags über den Router erreicht den Pod-Aufruf', async () => {
    answer = () => new Promise(() => {});
    const abort = new AbortController();
    const job = settle(new ProviderRouter().run('llm', 'qwen38-27b-fp8', { prompt: 'x' }, abort.signal));
    await until(() => jobs.length === 1);
    abort.abort();
    expect((await job).code).toBe('CANCELLED');
  });
});
