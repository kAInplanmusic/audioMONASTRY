// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetFleetWorkerAuth } from '../server/fleetWorkerAuth';
import { isAppActivityRequest } from '../server/idleSignal';
import { __resetPodEndpoints, applyPodEndpoints, clearPodEndpoints, podEndpointStatus } from '../server/podEndpoints';
import { registerAiRoutes } from '../server/routes/aiRoutes';
import { podBaseUrl, podToken } from '../src/core/ai/orchestrator/podRouting';

const IP = '8.8.8.8';
const SECRET = 'w'.repeat(40);
const ENV_KEYS = ['URL', 'ID', 'EUR_PER_HOUR'].flatMap((k) => ['VOICE', 'AUDIO_BRAIN'].map((r) => `VAST_POD_${k}_${r}`));
let dir = '';
let certPem = '';
let otherPem = '';

/** Wie `certificate()` in scripts/vast-pods.py. */
function podCertificate(name: string, san: string): string {
  const out = join(dir, `${name}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', out,
    '-days', '30', '-subj', `/CN=audiomonastry-${name}`, '-addext', `subjectAltName=${san}`], { stdio: 'ignore' });
  return readFileSync(out, 'utf8');
}

const endpoint = (extra: Record<string, unknown> = {}) =>
  ({ role: 'voice', url: `https://${IP}:4321`, certPem, podId: '777', eurPerHour: 0.4, ...extra });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pod-endpoints-'));
  certPem = podCertificate('voice', `IP:${IP}`);
  otherPem = podCertificate('fremd', `IP:${IP},DNS:example.com`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => vi.stubEnv('AI_GPU_PROVIDER', 'vast'));
afterEach(() => {
  __resetPodEndpoints();
  __resetFleetWorkerAuth();
  for (const key of ENV_KEYS) delete process.env[key];
  vi.unstubAllEnvs();
});

describe('Pod-Adressen zur Laufzeit (TODO 3.2)', () => {
  it('übernimmt Adresse, Preis und Zertifikat ohne Neustart und ersetzt das alte Zertifikat der Rolle', () => {
    const before = new Set(tls.getCACertificates('default')).size; // die Umgebung kann ein Zertifikat doppelt mitbringen
    expect(applyPodEndpoints(JSON.stringify([endpoint()]))).toEqual({ ok: true, roles: ['voice'] });
    expect(podBaseUrl('voice')).toBe(`https://${IP}:4321`);
    expect(process.env.VAST_POD_EUR_PER_HOUR_VOICE).toBe('0.4');
    expect(tls.getCACertificates('default')).toHaveLength(before + 1);
    const first = podEndpointStatus().voice;
    const renewed = podCertificate('voice2', `IP:${IP}`);
    expect(applyPodEndpoints(JSON.stringify([endpoint({ url: `https://${IP}:9999`, certPem: renewed })]))).toMatchObject({ ok: true });
    expect(podBaseUrl('voice')).toBe(`https://${IP}:9999`);
    expect(podEndpointStatus().voice).not.toBe(first);
    expect(tls.getCACertificates('default')).toHaveLength(before + 1);
    expect(JSON.stringify(podEndpointStatus())).not.toContain(IP);
  });

  it('nimmt den Pod-Zugang nur im Speicher an und vergisst Adressen beim Ausschalten', () => {
    delete process.env.AI_POD_TOKEN;
    expect(applyPodEndpoints(JSON.stringify([endpoint({ podToken: 'kurz' })])).ok).toBe(false);
    expect(applyPodEndpoints(JSON.stringify([endpoint({ podToken: 'p'.repeat(40) })]))).toMatchObject({ ok: true });
    expect(podToken()).toBe('p'.repeat(40));
    clearPodEndpoints();
    expect(podBaseUrl('voice')).toBe('');
    expect(podEndpointStatus()).toEqual({});
    delete process.env.AI_POD_TOKEN;
  });

  it('bildet denselben Fingerabdruck wie der Worker', () => {
    applyPodEndpoints(JSON.stringify([endpoint()]));
    const script = 'import hashlib,sys;print(hashlib.sha256((sys.argv[1]+"|"+sys.stdin.read()).encode()).hexdigest()[:16])';
    const python = execFileSync('python3', ['-c', script, `https://${IP}:4321`], { input: certPem, encoding: 'utf8' }).trim();
    expect(podEndpointStatus().voice).toBe(python);
    expect(readFileSync('scripts/vast-lifecycle-worker.py', 'utf8')).toContain("hashlib.sha256(f'{url}|{cert_pem}'.encode()).hexdigest()[:16]");
  });

  it('weist ungültige Berichte vollständig ab', () => {
    const good = endpoint({ role: 'audio-brain' });
    const bad = [
      { url: `http://${IP}:4321` }, { url: `https://${IP}:4321/pfad` }, { url: `https://user@${IP}:4321` }, { url: 'https://example.com:4321' },
      { url: 'https://10.0.0.5:4321' }, { url: 'https://127.0.0.1:4321' }, { url: 'https://169.254.169.254:80' }, { url: `https://${IP}:0` },
      { url: 'https://8.8.4.4:4321' }, { certPem: otherPem }, { certPem: 'kein Zertifikat' }, { role: 'unbekannt' },
      { eurPerHour: 0 }, { eurPerHour: 99 }, { podId: 'x\nVAST=1' }, { extra: 1 },
    ];
    for (const change of bad) {
      expect(applyPodEndpoints(JSON.stringify([good, endpoint(change)])), JSON.stringify(change).slice(0, 80)).toMatchObject({ ok: false });
    }
    expect(applyPodEndpoints(JSON.stringify([endpoint()]), Date.now() + 40 * 86_400_000)).toMatchObject({ ok: false });
    expect(applyPodEndpoints('{')).toMatchObject({ ok: false });
    expect(applyPodEndpoints('[]')).toMatchObject({ ok: false });
    expect(podEndpointStatus()).toEqual({});
    expect(podBaseUrl('audio-brain')).toBe('');
  });

  it('nimmt über die Route nur vom Worker signierte Berichte an', async () => {
    vi.stubEnv('AI_FLEET_WORKER_SECRET', SECRET);
    const app = express();
    app.use(express.json());
    registerAiRoutes(app, { metrics: { aiRequests: 0, aiFailures: 0, aiCacheHits: 0, aiCacheMisses: 0 } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ai/fleet`;
    const payload = JSON.stringify([endpoint()]);
    const send = async (headers: Record<string, string>) => (await fetch(`${base}/pod-endpoints`,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ payload }) })).status;
    const post = (text: string, at = Date.now()) => send({
      'x-fleet-worker-timestamp': String(at),
      'x-fleet-worker-signature': createHmac('sha256', SECRET).update(`${at}|${text}`).digest('hex'),
    });
    try {
      expect(await send({})).toBe(401);
      expect(await post(payload)).toBe(401); // Signatur ohne Zweckbindung (z. B. eines Guthabenberichts)
      expect(await post(`pod-endpoints|${payload} `)).toBe(401);
      expect(podEndpointStatus()).toEqual({});
      expect(await post(`pod-endpoints|${payload}`)).toBe(200);
      const status = (await (await fetch(`${base}/status`)).json()) as { podEndpoints: Record<string, string> };
      expect(Object.keys(status.podEndpoints)).toEqual(['voice']);
    } finally {
      server.close();
    }
  });

  it('Worker-Berichte halten die App nicht wach (sonst wird die Flotte nie abgebaut)', () => {
    expect(isAppActivityRequest('POST', '/api/ai/fleet/worker-report')).toBe(false);
    expect(isAppActivityRequest('POST', '/api/ai/fleet/pod-endpoints')).toBe(false);
    expect(isAppActivityRequest('POST', '/api/ai/fleet/wake')).toBe(true);
  });
});
