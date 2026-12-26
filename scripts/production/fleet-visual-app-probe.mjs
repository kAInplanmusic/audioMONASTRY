// Funktionstest der Visuals ueber die App: Sitzung betreten, mixerMONK halten, Pod-Renderer starten, Features senden, Bilder zaehlen.
import { io } from 'socket.io-client';

const base = process.env.APP_URL || 'http://127.0.0.1:8080';
const token = process.env.STUDIO_ACCESS_TOKEN || '';
const userId = 'fleet-visual-probe';
const headers = { 'x-studio-token': token, 'x-session-id': userId, 'content-type': 'application/json' };
const socket = io(base, { path: '/webrtc-signaling', transports: ['websocket'], reconnection: false, auth: { token }, timeout: 10000 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const api = async (path, body) => {
  const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const out = { passed: false };
try {
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', (error) => reject(new Error('Socket: ' + error.message)));
  });
  socket.emit('join-session', { userId });
  for (let i = 0; i < 20; i += 1) {
    out.isHolder = (await api('/api/visual/pod/status')).body.isHolder === true;
    if (out.isHolder) break;
    await sleep(500);
  }
  if (!out.isHolder) throw new Error('mixerMONK nicht erhalten');
  const started = await api('/api/visual/pod/start', { resolution: '1080p', fps: 30, track: { artist: 'Test', title: 'App-Lauf' } });
  out.start = started.body.ok === true ? 'ok' : `HTTP ${started.status} ${started.body.reason ?? ''} ${started.body.status ?? ''}`.trim();
  if (started.body.ok !== true) throw new Error('Start: ' + out.start);
  const begin = Date.now();
  while (Date.now() - begin < 12000) {
    const phase = (((Date.now() - begin) / 1000) * 2.1) % 1;
    await api('/api/visual/pod/features', { bass: 1 - phase, mid: 0.5, treble: 0.4, rms: 0.5, onset: phase < 0.1 ? 1 : 0, energy: 0.7, bpm: 126, beatPhase: phase });
    await sleep(33);
  }
  const status = (await api('/api/visual/pod/status')).body;
  Object.assign(out, { state: status.state, framesFromPod: status.framesFromPod, featuresSent: status.featuresSent, featuresDropped: status.featuresDropped });
  out.passed = status.state === 'running' && Number(status.framesFromPod) >= 100;
} catch (error) {
  out.error = String(error.message ?? error).slice(0, 300);
} finally {
  await api('/api/visual/pod/stop', {}).catch(() => {});
  socket.disconnect();
}
console.log(JSON.stringify(out));
process.exit(out.passed ? 0 : 1);
