import { afterEach, expect, it, vi } from 'vitest';
import { openBackendMainPublisher, type BackendMainPublisher } from '../src/core/audio/backendMainPublisher';
import { BackendMainTimeline } from '../src/core/audio/backendMainTimeline';
import { decodeBackendMainInput } from '../src/core/transport/backendMainProtocol';
import { BackendMainMixer } from '../server/backendMainMixer';

const RATE = 96_000, SOURCE = 48_000;
const open: BackendMainPublisher[] = [];
afterEach(() => { open.splice(0).forEach((p) => p.close()); });

/** Eine Quelle dieses Geräts; ihre Pakete landen im echten Mischer. `readyFrame`: Serverstand beim Verbinden. */
async function line(mixer: BackendMainMixer, id: 'drop' | 'song', readyFrame: number, timeline?: BackendMainTimeline) {
  const socket = { readyState: 1, bufferedAmount: 0, onmessage: null as ((e: { data: string }) => void) | null, close: vi.fn(),
    send: (packet: Uint8Array) => { const d = decodeBackendMainInput(packet)!; mixer.enqueue(id, d.sequence, d.startFrame, d.pcm, d.shift); } };
  const errors: Error[] = [];
  const opening = openBackendMainPublisher({ requestTicket: async () => ({ ticket: 't', session: 's', role: 'contributor', plugin: id }), createSocket: () => socket as unknown as WebSocket,
    origin: 'https://example.test', timeline, onError: (e) => errors.push(e) }, id);
  await Promise.resolve();
  socket.onmessage?.({ data: JSON.stringify({ type: 'ready', sampleRate: RATE, frame: readyFrame, format: 's24le', channels: 2 }) });
  const publisher = await opening;
  open.push(publisher);
  /** Sekunde Ton ab `from` (Frames der Geräteuhr) mit einem Schlag an `hit`. */
  const play = (from: number, hit: number) => {
    for (let at = from; at < from + SOURCE * 0.6; at += 480) {
      const data = new Float32Array(480);
      if (hit >= at && hit < at + 480) data[hit - at] = 0.3;
      publisher.send({ channels: [data, data], frameCount: 480, sampleRate: SOURCE, timestamp: at / SOURCE });
    }
    expect(errors).toEqual([]);
  };
  return { play, publisher };
}
/** Erster und letzter Frame, an dem der Main laut ist, und der höchste Pegel. */
function hit(mixer: BackendMainMixer, seconds: number): { first: number; last: number; peak: number } {
  let first = Infinity, last = -1, peak = 0;
  for (let n = 0; n < seconds * 100; n++) {
    const { pcm, startFrame, frames } = mixer.mix(RATE / 100);
    for (let i = 0; i < frames; i++) {
      const v = Math.abs(pcm.readIntLE(i * 6, 3)) / 8388608;
      if (v > 0.27) { first = Math.min(first, startFrame + i); last = startFrame + i; }
      peak = Math.max(peak, v);
    }
  }
  return { first, last, peak };
}

it('zwei Quellen eines Geräts liegen im Main samplegenau übereinander, egal wann ihre Verbindung stand', async () => {
  const run = async (timeline?: BackendMainTimeline) => {
    const mixer = new BackendMainMixer(RATE);
    const title = await line(mixer, 'song', 0, timeline);
    title.play(10_000, 30_000);
    // Das Pad startet später, und seine Verbindung brauchte 73 ms.
    const pad = await line(mixer, 'drop', 0.073 * RATE + 2 * (20_000 - 10_000), timeline);
    pad.play(20_000, 30_000);
    return hit(mixer, 2);
  };
  const shared = await run(new BackendMainTimeline());
  expect(shared.last - shared.first).toBeLessThanOrEqual(2);
  expect(shared.peak).toBeGreaterThan(0.5);
  // Gegenprobe: ohne gemeinsame Achse sind es zwei Schläge im Abstand des Verbindungsaufbaus.
  const alone = await run();
  expect(alone.last - alone.first).toBe(0.073 * RATE);
  expect(alone.peak).toBeLessThan(0.33);
});

it('neue Achse, sobald keine Quelle mehr verbunden ist, die Session wechselt oder die alte zu spät käme', () => {
  const t = new BackendMainTimeline(), at = (o: object = {}) => t.join({ session: 's', sourceRate: SOURCE, rate: RATE, sourceFrame: 0, readyFrame: 0, ...o });
  const a = at();
  expect(a.frame).toBe(RATE);
  expect(at({ sourceFrame: SOURCE, readyFrame: 1.5 * RATE }).frame).toBe(2 * RATE);
  expect(at({ session: 'x', sourceFrame: SOURCE, readyFrame: 1.5 * RATE }).frame).toBe(2.5 * RATE);
  const b = new BackendMainTimeline(), first = b.join({ session: 's', sourceRate: SOURCE, rate: RATE, sourceFrame: 0, readyFrame: 0 });
  first.leave(); first.leave();
  const next = b.join({ session: 's', sourceRate: SOURCE, rate: RATE, sourceFrame: SOURCE, readyFrame: 1.5 * RATE });
  expect(next.frame).toBe(2.5 * RATE);
  // Geräteuhr weggelaufen: lieber eine eigene Achse als Pakete, die der Server ablehnt.
  expect(b.join({ session: 's', sourceRate: SOURCE, rate: RATE, sourceFrame: 2 * SOURCE, readyFrame: 4.4 * RATE }).frame).toBe(5.4 * RATE);
  a.leave();
});
