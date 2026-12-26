// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VastProvider } from '../src/core/ai/orchestrator/vastProvider';

// Manifest-Fristen (clap-music 120 s) wuerden den kurzen Test-Timeout anheben; hier zaehlt nur die Env-Frist.
vi.mock('../src/core/ai/orchestrator/manifestLimits', async (original) => ({
  ...(await original<typeof import('../src/core/ai/orchestrator/manifestLimits')>()),
  podTaskDeadlineMs: (_model: string, configuredMs: number) => configuredMs,
}));
vi.mock('../src/core/ai/orchestrator/podStartTriggers', () => ({
  ensurePodForJob: vi.fn(), markPodStale: vi.fn(), notePodActivity: vi.fn(),
  PodWakeBlockedError: class extends Error {},
}));

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const output = { status: 'success', result: { embedding: [1, 2, 3] } };

beforeEach(() => {
  vi.stubEnv('AI_GPU_PROVIDER', 'vast');
  vi.stubEnv('AI_POD_TOKEN', 'fixture-token-longer-than-thirty-two-characters');
  vi.stubEnv('VAST_POD_URL_EARS', 'https://ears.example');
  vi.stubEnv('VAST_POLL_INITIAL_MS', '0');
  vi.stubEnv('VAST_AI_TASK_TIMEOUT_MS', '2000');
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('native Vast jobs preserve worker completion contracts', () => {
  it('runLong polls the same queued job and returns its worker envelope', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ id: 'job/1', status: 'IN_QUEUE' }))
      .mockResolvedValueOnce(response({ id: 'job/1', status: 'IN_PROGRESS' }))
      .mockResolvedValueOnce(response({ id: 'job/1', status: 'COMPLETED', output }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {})).resolves.toEqual(output);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://ears.example/run', 'https://ears.example/status/job%2F1', 'https://ears.example/status/job%2F1',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ input: { task: 'audio.embed', model: 'clap-music', input: {} } });
  });

  it('short tasks retain runsync and follow a cold-start receipt without resubmitting', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ id: 'cold', status: 'IN_QUEUE' }))
      .mockResolvedValueOnce(response({ id: 'cold', status: 'COMPLETED', output }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new VastProvider('ears').run('audio.embed', 'clap-music', {})).resolves.toEqual(output);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://ears.example/runsync', 'https://ears.example/status/cold']);
  });

  it('does not treat missing job identity or missing completed output as success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ status: 'IN_QUEUE' })));
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {})).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ status: 'COMPLETED' })));
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {})).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('propagates worker failures inside a COMPLETED job and preserves nonretryable model failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ status: 'COMPLETED', output: { status: 'error', code: 'MODEL_UNAVAILABLE', message: 'not resident' } })));
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {})).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', retryable: false });
  });

  /** Antwort, die in Stuecken eintrifft; ohne `finish` bleibt sie mittendrin stehen. */
  const trickle = (body: unknown, signal: AbortSignal, stepMs: number, finish = true) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        signal.addEventListener('abort', () => { try { controller.error(signal.reason); } catch { /* schon zu */ } }, { once: true });
        const size = Math.ceil(bytes.length / 6);
        for (let i = 0; i < (finish ? 6 : 2) && !signal.aborted; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, stepMs));
          if (!signal.aborted) controller.enqueue(bytes.slice(i * size, (i + 1) * size));
        }
        if (finish && !signal.aborted) controller.close();
      },
    }));
  };

  it('keeps a slow but steady result download beyond the stall limit (rental 2026-12-26)', async () => {
    vi.stubEnv('VAST_STALL_TIMEOUT_MS', '150');
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => (url.endsWith('/run')
      ? response({ id: 'slow', status: 'IN_QUEUE' })
      : trickle({ id: 'slow', status: 'COMPLETED', output }, init.signal as AbortSignal, 50)));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {})).resolves.toEqual(output);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up on a result download that stalls and fetches it again', async () => {
    vi.stubEnv('VAST_STALL_TIMEOUT_MS', '100');
    let polls = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/run')) return response({ id: 'stall', status: 'IN_QUEUE' });
      polls += 1;
      return trickle({ id: 'stall', status: 'COMPLETED', output }, init.signal as AbortSignal, 5, polls > 1);
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {})).resolves.toEqual(output);
    expect(polls).toBe(2);
  });

  const dropped = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

  it('submits once more when the connection drops immediately (rental 2026-12-26)', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(dropped('UND_ERR_SOCKET'))
      .mockResolvedValueOnce(response({ id: 'again', status: 'COMPLETED', output }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new VastProvider('ears').run('audio.embed', 'clap-music', {})).resolves.toEqual(output);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after the second drop and never resubmits after an HTTP or TLS error', async () => {
    const twice = vi.fn().mockRejectedValue(dropped('ECONNRESET'));
    vi.stubGlobal('fetch', twice);
    await expect(new VastProvider('ears').run('audio.embed', 'clap-music', {})).rejects.toThrow('fetch failed');
    expect(twice).toHaveBeenCalledTimes(2);
    const http = vi.fn().mockResolvedValue(response({}, 503));
    vi.stubGlobal('fetch', http);
    await expect(new VastProvider('ears').run('audio.embed', 'clap-music', {})).rejects.toMatchObject({ code: 'HTTP_503' });
    expect(http).toHaveBeenCalledTimes(1);
    const tls = vi.fn().mockRejectedValue(dropped('DEPTH_ZERO_SELF_SIGNED_CERT'));
    vi.stubGlobal('fetch', tls);
    await expect(new VastProvider('ears').run('audio.embed', 'clap-music', {})).rejects.toThrow('fetch failed');
    expect(tls).toHaveBeenCalledTimes(1);
  });

  it('retries a transient status failure without creating another paid job', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ id: 'retry', status: 'IN_QUEUE' }))
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({ status: 'COMPLETED', output }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {})).resolves.toEqual(output);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(1);
  });

  it.each(['cancel', 'timeout'] as const)('bounds an in-flight status fetch on %s and requests remote cancellation', async (kind) => {
    const caller = new AbortController();
    if (kind === 'timeout') vi.stubEnv('VAST_AI_TASK_TIMEOUT_MS', '40');
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/run')) return response({ id: 'pending', status: 'IN_QUEUE' });
      if (url.includes('/cancel/')) return response({ cancelled: true });
      return new Promise<Response>((_resolve, reject) => {
        const aborted = () => reject(init.signal?.reason);
        init.signal?.addEventListener('abort', aborted, { once: true });
        if (init.signal?.aborted) aborted();
        if (kind === 'cancel') caller.abort();
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(new VastProvider('ears').runLong('audio.embed', 'clap-music', {}, caller.signal))
      .rejects.toMatchObject({ code: kind === 'cancel' ? 'CANCELLED' : 'TIMEOUT' });
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === 'https://ears.example/cancel/pending')).toBe(true));
  });
});
