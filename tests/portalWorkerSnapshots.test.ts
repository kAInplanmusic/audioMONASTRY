/**
 * Abbau der Hetzner-Flotte im Portal-Cron (app-1 ist aus).
 *
 * INFRA-HETZNER-008: erst Snapshot, dann löschen, und nur löschen, wenn der
 * Snapshot bestätigt ist. Löschen ohne bestätigten Snapshot = Datenverlust.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import portalWorker from '../services/portal-worker/src/index.js';

const ROLES = ['app', 'sfu', 'media', 'edge'];
const OFF = ROLES.map((role, i) => ({
  id: i + 1,
  name: `audiomonastry-${role}-1`,
  status: role === 'app' ? 'off' : 'running',
  labels: { role, app: 'audioMONASTRY' } as Record<string, string>,
}));

interface Options {
  servers?: { id: number; name: string; status: string; labels: Record<string, string> }[];
  images?: { id: number; created: string; description?: string; name?: string; labels?: Record<string, string> }[];
  /** Antwort von `GET /v1/actions/:id`. */
  actionStatus?: string;
  createImageStatus?: number;
  deleteServerStatus?: number;
  env?: Record<string, unknown>;
}

async function cron({ servers = OFF, images = [], actionStatus = 'success', createImageStatus = 200, deleteServerStatus = 200, env = {} }: Options = {}) {
  const calls: string[] = [];
  const snapshots: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const path = url.pathname.replace('/v1', '');
    if (url.host === 'console.vast.ai') return Response.json({ instances: [] });
    expect(url.host).toBe('api.hetzner.cloud');
    if (method === 'DELETE') {
      calls.push(`delete ${path}`);
      return Response.json({}, { status: path.startsWith('/servers/') ? deleteServerStatus : 200 });
    }
    if (path.endsWith('/create_image')) {
      calls.push(`snapshot ${path.split('/')[2]}`);
      snapshots.push(JSON.parse(String(init.body)));
      return Response.json(createImageStatus === 200 ? { action: { id: 100 + snapshots.length } } : { error: {} }, { status: createImageStatus });
    }
    if (path.startsWith('/actions/')) return Response.json({ action: { status: actionStatus } });
    if (path === '/servers') return Response.json({ servers });
    if (path === '/images') return Response.json({ images });
    if (path === '/floating_ips') {
      return Response.json({ floating_ips: [{ id: 7, name: 'audiomonastry-floating' }, { id: 8, name: 'other-project' }] });
    }
    throw new Error(`unerwarteter Aufruf ${method} ${path}`);
  }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await portalWorker.scheduled({}, {
    HCLOUD_TOKEN: 'hcloud-token', VAST_API_KEY: 'vast-test-only', VAST_PAUSE_MS: '0', SNAPSHOT_POLL_MS: '0',
    GPU_GUARD: { get: async () => null, put: async () => {} },
    ...env,
  });
  return {
    calls, snapshots,
    deletes: calls.filter((c) => c.startsWith('delete')),
    log: log.mock.calls.flat().join('\n'),
    error: error.mock.calls.flat().join('\n'),
  };
}

describe('INFRA-HETZNER-008 · Abbau zieht erst Snapshots, dann löscht er', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('legt je Knoten einen Snapshot an und löscht erst danach', async () => {
    const { calls, snapshots, log } = await cron();
    expect(calls.slice(0, 8)).toEqual([
      'snapshot 1', 'snapshot 2', 'snapshot 3', 'snapshot 4',
      'delete /servers/1', 'delete /servers/2', 'delete /servers/3', 'delete /servers/4',
    ]);
    expect(snapshots.map((s) => (s.labels as { role: string }).role)).toEqual(ROLES);
    for (const s of snapshots) {
      expect(s).toMatchObject({ type: 'snapshot', labels: { app: 'audioMONASTRY' } });
      expect(s.description).toMatch(/^audiomonastry-snapshot-(app|sfu|media|edge)-\d{4}-\d\d-\d\d$/);
    }
    expect(log).toContain('4 von 4 Servern gelöscht');
  });

  it('gibt nur die eigene Floating-IP und die eigenen DNS-Records frei', async () => {
    const { deletes } = await cron();
    expect(deletes.slice(4)).toEqual([
      'delete /floating_ips/7',
      ...['@', 'www', 'sfu', 'master'].map((name) => `delete /zones/audiomonastry.de/rrsets/${name}/A`),
    ]);
  });

  it.each([
    ['Snapshot fehlgeschlagen', { actionStatus: 'error' }, 'Snapshot-Status error'],
    ['Snapshot nicht rechtzeitig fertig', { actionStatus: 'running', env: { STOP_SNAPSHOT_TIMEOUT_S: '0', SNAPSHOT_POLL_MS: '1' } }, 'Snapshot-Status timeout'],
    ['Snapshot abgelehnt', { createImageStatus: 422 }, 'HTTP 422'],
    ['Snapshot-Dienst gestört', { createImageStatus: 503 }, 'HTTP 503'],
  ])('%s: nichts wird gelöscht, IP und DNS bleiben, der Grund steht im Log', async (_name, options, reason) => {
    const { deletes, log, error } = await cron(options);
    expect(deletes).toEqual([]);
    expect(log).toContain('0 von 4 Servern gelöscht');
    expect(error).toContain('audiomonastry-app-1 bleibt stehen');
    expect(error).toContain(reason);
  });

  it('lehnt Hetzner das Löschen ab, bleiben IP und DNS und der Lauf meldet keinen Erfolg', async () => {
    const { deletes, log, error } = await cron({ deleteServerStatus: 500 });
    expect(deletes).toEqual([1, 2, 3, 4].map((id) => `delete /servers/${id}`));
    expect(log).toContain('0 von 4 Servern gelöscht');
    expect(error).toContain('Löschen fehlgeschlagen (HTTP 500)');
  });

  it('fasst eine laufende Flotte und fremde Server nicht an', async () => {
    const foreign = { id: 50, name: 'fremder-server', status: 'off', labels: {} };
    const running = OFF.map((s) => ({ ...s, status: 'running' }));
    expect((await cron({ servers: [...running, foreign] })).calls).toEqual([]);
    vi.unstubAllGlobals();
    expect((await cron({ servers: [...OFF, foreign] })).calls.join()).not.toContain('50');
  });

  it('behält je Rolle die letzten zwei Snapshots, auch solche ohne Label, und lässt fremde Images stehen', async () => {
    const day = (d: number) => `2026-09-0${d}T10:00:00+00:00`;
    const { deletes } = await cron({
      images: [
        { id: 201, created: day(1), description: 'audiomonastry-snapshot-app-2026-09-01' },
        { id: 203, created: day(3), labels: { app: 'audioMONASTRY', role: 'app' } },
        { id: 202, created: day(2), labels: { app: 'audioMONASTRY', role: 'app' } },
        { id: 204, created: day(1), labels: { app: 'audioMONASTRY', role: 'sfu' } },
        { id: 205, created: day(1), description: 'fremdes-image' },
      ],
    });
    expect(deletes.filter((c) => c.includes('/images/'))).toEqual(['delete /images/201']);
  });
});
