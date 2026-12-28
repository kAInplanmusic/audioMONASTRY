// Merkzeichen im Studio-Speicher der laufenden App: belegt, dass der Arbeitsstand Sicherung und Neuaufbau übersteht.
// Aufruf: node scripts/production/live-marker.mjs set|check|clear [Basis-URL]. Bibliothek und Plugin-Werte bleiben unberührt.
import { pathToFileURL } from 'node:url';
import { io } from 'socket.io-client';

export const KEY = 'generalprobe_merkzeichen';

export async function readMarker(base, token) {
  const res = await fetch(base + '/api/store', { headers: { 'x-studio-token': token }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`STORE_HTTP_${res.status}`);
  const raw = (await res.json()).entries?.[KEY];
  return typeof raw === 'string' ? JSON.parse(raw) : null;
}

async function send(base, token, event, data) {
  const socket = io(base, { path: '/webrtc-signaling', transports: ['websocket'], reconnection: false, auth: { token }, timeout: 15_000 });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('JOIN_TIMEOUT')), 20_000);
      const fail = (code) => () => { clearTimeout(timer); reject(new Error(code)); };
      socket.once('connect_error', fail('SOCKET_CONNECT'));
      socket.once('session-full', fail('SESSION_FULL'));
      socket.once('session-members', () => { clearTimeout(timer); resolve(); });
      socket.once('connect', () => socket.emit('join-session', { userId: 'generalprobe' }));
    });
    socket.emit(event, data);
    // Gleiche Verbindung, gleiche Reihenfolge: nach dieser Antwort ist der Eintrag verarbeitet.
    await socket.timeout(10_000).emitWithAck('clock-ping', { t0: Date.now() });
  } finally {
    socket.disconnect();
  }
}

export async function run(action, base, token, value = new Date().toISOString()) {
  if (action === 'set') await send(base, token, 'store-set', { key: KEY, value: JSON.stringify(value) });
  else if (action === 'clear') await send(base, token, 'store-remove', { key: KEY });
  else if (action !== 'check') throw new Error('AUFRUF: set|check|clear');
  const found = await readMarker(base, token);
  const ok = action === 'set' ? found === value : action === 'clear' ? found === null : found !== null;
  return { action, marker: found, ok };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = (process.env.STUDIO_ACCESS_TOKEN ?? '').trim();
  const [action = '', base = 'https://audiomonastry.de'] = process.argv.slice(2);
  try {
    if (!token) throw new Error('STUDIO_ACCESS_TOKEN fehlt');
    const result = await run(action, base, token);
    console.log(JSON.stringify(result));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ action, ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
