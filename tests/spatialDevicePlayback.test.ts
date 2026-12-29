import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_BLOCK, DEVICE_LEAD_S, SpatialDevicePlayback } from '../src/audio/spatial/spatialDevicePlayback';
import { DriftController, DriftResampler, DRIFT_MAX_PPM } from '../src/core/spatial/v2/driftResampler';
import { assignPortsInOrder, confirmDevicePort, logicalChannelIds, normalizeOutputDevices, selectOutputDevice, setCalibration, setDevicePort } from '../src/core/spatial/v2/deviceProfile';
import type { SpatialOutputAdapter, SpatialOutputConfig } from '../src/core/spatial/v2/outputAdapter';
import { DEFAULT_ROOM_SETUP, type SpatialRoomSetup } from '../src/core/spatial/v2/roomSetup';
import { SpeakerCorrectionStage } from '../src/core/spatial/v2/speakerCorrection';
import { VSO_BLOCK, type VirtualSpatialOutputConsumer } from '../src/core/spatial/v2/virtualSpatialOutput';

const sine = (n: number, hz: number, rate: number, from = 0) => Float32Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * hz * (i + from) / rate));
afterEach(() => { vi.useRealTimers(); });

describe('Taktausgleich', () => {
  it.each([[48000, 48000, 0], [48000, 48000, 1000], [48000, 44100, -300], [44100, 48000, 120], [48000, 96000, 0]])(
    '%i → %i Hz bei %i ppm: Ton bleibt sauber, Kanäle bleiben getrennt', (inRate, outRate, ppm) => {
      const rs = new DriftResampler(2, inRate, outRate, 128);
      const out = [new Float32Array(outRate + 4000), new Float32Array(outRate + 4000)];
      let n = 0;
      for (let b = 0; b < Math.floor(inRate / 128); b++) n += rs.process([sine(128, 5000, inRate, b * 128), new Float32Array(128)], 128, ppm, out, n);
      expect(n / outRate).toBeCloseTo(1 / (1 + ppm / 1e6), 2);
      // Bester Sinus derselben Frequenz abgezogen: der Rest ist Fehler.
      const from = 2000, len = 30000, w = 2 * Math.PI * 5000 * (1 + ppm / 1e6) / outRate;
      let s = 0, c = 0;
      for (let i = 0; i < len; i++) { s += out[0][from + i] * Math.sin(w * i) * 2 / len; c += out[0][from + i] * Math.cos(w * i) * 2 / len; }
      let err = 0;
      for (let i = 0; i < len; i++) err += (out[0][from + i] - s * Math.sin(w * i) - c * Math.cos(w * i)) ** 2 / len;
      expect(Math.hypot(s, c)).toBeCloseTo(1, 2);
      expect(10 * Math.log10(err / 0.5)).toBeLessThan(-60);
      expect(out[1].every((x) => x === 0)).toBe(true);
    });
  it.each([-400, -50, 0, 200, 400])('Gerätetakt %i ppm daneben: Vorrat bleibt eine Stunde stabil', (ppm) => {
    const target = 0.15, ctl = new DriftController(target), block = 1024 / 48000;
    let queue = target, min = 1, max = 0;
    for (let t = 0, i = 0; t < 3600; t += block, i++) {
      // Studio liefert, Gerät verbraucht nach eigener Uhr; Messwert schwankt um ±10 ms.
      queue += block / (1 + ctl.ppm / 1e6) - block * (1 + ppm / 1e6);
      ctl.update(queue + ((i * 7919) % 21 - 10) / 1000, block);
      min = Math.min(min, queue); max = Math.max(max, queue);
      expect(Math.abs(ctl.ppm)).toBeLessThanOrEqual(DRIFT_MAX_PPM);
    }
    expect(min).toBeGreaterThan(0.1); expect(max).toBeLessThan(0.2);
    expect(queue).toBeCloseTo(target, 2);
  });
});

describe('Korrekturstufe', () => {
  it('Pegel, Laufzeit und Polarität stimmen; A/B-Wechsel blendet', () => {
    const st = new SpeakerCorrectionStage(2, 48000, [{ trimDb: -6, delayMs: 1, polarity: -1 }]);
    const out = [new Float32Array(128), new Float32Array(128)], imp = new Float32Array(128); imp[0] = 1;
    st.process([imp, imp], 128, out);
    expect(out[0].findIndex((x) => x !== 0)).toBe(48); expect(out[0][48]).toBeCloseTo(-0.501, 3);
    expect(out[1][0]).toBe(1);
    const dc = new Float32Array(128).fill(1);
    for (let i = 0; i < 3; i++) st.process([dc, dc], 128, out);
    let last = out[0][127];
    st.set([]);
    for (let b = 0; b < 10; b++) { st.process([dc, dc], 128, out); for (const x of out[0]) { expect(Math.abs(x - last)).toBeLessThan(0.01); last = x; } }
    expect(last).toBe(1);
  });
});

/** Gerät mit eigener Uhr. */
class ClockedDevice implements SpatialOutputAdapter {
  readonly transport = 'webaudio' as const;
  blocks: Float32Array[][] = []; closed = 0; nowS = 0; next = 0; lost = false; opens = 0;
  constructor(private readonly id: string, private readonly rate = 48000) {}
  async probe() { return [{ id: this.id, label: 'x', transport: 'webaudio' as const, maxDiscreteChannels: 32, supportedSampleRates: [this.rate], sampleFormats: ['f32' as const], supportsExclusive: false, clockDomain: 'x', online: true }]; }
  async open() { this.opens++; }
  async write(block: readonly Float32Array[]) {
    if (this.lost) throw new Error('Device lost');
    if (this.next < this.nowS) this.next = this.nowS + DEVICE_LEAD_S;
    this.next += block[0].length / this.rate; this.blocks.push(block.map((c) => c.slice()));
  }
  stats() { return { blocks: this.blocks.length, underruns: 0, latencyMs: 180, queuedMs: Math.max(0, this.next - this.nowS) * 1000, peaks: [] }; }
  async close() { this.closed++; }
}
function setup(p: Partial<SpatialRoomSetup> = {}) {
  let room: SpatialRoomSetup = { ...DEFAULT_ROOM_SETUP, satellites: 12, ...p };
  const ids = logicalChannelIds(room.satellites, room.subs);
  let output = assignPortsInOrder(selectOutputDevice(undefined, { key: 'out-a', label: 'A' }), ids);
  for (const id of ids) output = confirmDevicePort(output, id, true);
  room = { ...room, output };
  const config: SpatialOutputConfig = { deviceId: 'out-a', logicalChannels: room.satellites, subs: room.subs, sampleRate: 48000, blockSize: DEVICE_BLOCK, channelMap: ids.map((_, i) => i) };
  let consumer: VirtualSpatialOutputConsumer | null = null;
  const source = { subscribeVirtualOutput: (c: VirtualSpatialOutputConsumer) => { consumer = c; return () => { consumer = null; }; } };
  let seq = 0;
  const device = new ClockedDevice('out-a'), pb = new SpatialDevicePlayback();
  const push = (n: number, value: (ch: number) => number = (ch) => (ch + 1) / 100, clock = 1) => { for (let i = 0; i < n; i++) {
    device.nowS += clock * VSO_BLOCK / 48000;
    consumer?.({ sequence: seq++, endFrame: 0, channels: ids.map((_, c) => new Float32Array(VSO_BLOCK).fill(value(c))) }); } };
  return { room, config, source, device, pb, push, skip: (n: number) => { seq += n; }, listening: () => consumer !== null };
}

describe('Musik auf das Gerät', () => {
  it('jeder Kanal kommt auf seinem Platz an, mit sanftem Einblenden und stetigem Verlauf', async () => {
    const t = setup({ subs: 2 });
    t.pb.attach(t.source, 48000);
    await t.pb.start(t.device, t.config, t.room);
    expect(t.pb.getState().status).toBe('playing');
    t.push(500);
    const last = t.device.blocks.at(-1)!;
    expect(last).toHaveLength(14);
    last.forEach((c, i) => expect(c[500]).toBeCloseTo((i + 1) / 100, 4));
    let prev = 0;
    for (const b of t.device.blocks) for (const x of b[13]) { expect(Math.abs(x - prev)).toBeLessThan(0.001); prev = x; }
    expect(t.pb.getState()).toMatchObject({ latencyMs: 180, gaps: 0 });
  });
  it('Lücken im Zulauf werden gezählt und als Stille gefüllt; Rückstau wächst nicht', async () => {
    const t = setup();
    t.pb.attach(t.source, 48000);
    await t.pb.start(t.device, t.config, t.room);
    t.push(400); const before = t.device.blocks.length;
    t.skip(8); t.push(400);
    expect(t.device.blocks.length - before).toBe(Math.round(408 * VSO_BLOCK / DEVICE_BLOCK));
    expect(t.pb.getState().gaps).toBe(8);
    // Studio liefert plötzlich 1 s auf einmal: Vorrat bleibt begrenzt.
    t.push(375, undefined, 0);
    expect(t.device.stats().queuedMs).toBeGreaterThan(300); expect(t.device.stats().queuedMs).toBeLessThan(DEVICE_LEAD_S * 1000 + 230);
  });
  it('Korrektur aus der Session greift live, andere Verkabelung stoppt', async () => {
    const t = setup();
    t.pb.attach(t.source, 48000);
    await t.pb.start(t.device, t.config, t.room);
    t.push(500);
    const cal = { ...t.room, output: setCalibration(t.room.output!, { enabled: true, channels: { SAT01: { trimDb: -6, delayMs: 0, polarity: -1 } } }) };
    t.pb.updateRoom(cal); t.push(40);
    expect(t.device.blocks.at(-1)![0][1000]).toBeCloseTo(-0.00501, 4);
    expect(t.device.blocks.at(-1)![1][1000]).toBeCloseTo(0.02, 4);
    t.pb.updateRoom({ ...cal, output: setDevicePort(cal.output, 'SAT02', 20) });
    expect(t.pb.getState()).toMatchObject({ status: 'off' }); expect(t.pb.getState().notice).toContain('gestoppt');
    expect(t.listening()).toBe(false);
    await vi.waitFor(() => expect(t.device.closed).toBe(1), { timeout: 2000 });
    // Letzter Block klingt aus statt abzureißen.
    expect(t.device.blocks.at(-1)![1][DEVICE_BLOCK - 1]).toBe(0);
  });
  it('Gerät weg, Monitor weg, Start ohne Bestätigung oder während des Öffnens beendet: Gerät ist frei', async () => {
    const t = setup();
    t.pb.attach(t.source, 48000);
    await t.pb.start(t.device, t.config, t.room);
    t.push(20); t.device.lost = true; t.push(20);
    await vi.waitFor(() => expect(t.pb.getState().notice).toContain('Gerät verloren'));
    expect(t.device.closed).toBe(1);
    t.device.lost = false;
    await t.pb.start(t.device, t.config, t.room); t.pb.detach();
    expect(t.pb.getState()).toMatchObject({ ready: false, status: 'off' });
    await t.pb.start(t.device, t.config, t.room); expect(t.device.opens).toBe(2);
    t.pb.attach(t.source, 48000);
    const pending = t.pb.start(t.device, t.config, t.room); t.pb.stop(); await pending;
    expect(t.listening()).toBe(false); expect(t.pb.getState().status).toBe('off');
    await vi.waitFor(() => expect(t.device.closed).toBe(t.device.opens), { timeout: 2000 });
    await t.pb.start(t.device, t.config, { ...t.room, output: undefined }); expect(t.device.opens).toBe(3);
  });
  it('gespeicherte Einmessung wird begrenzt und fällt bei neuem Anschluss weg', () => {
    const { room } = setup();
    const raw = setCalibration(room.output!, { enabled: true, channels: { SAT01: { trimDb: 20, delayMs: 500, polarity: 7 as 1 }, X: { trimDb: 0, delayMs: 0, polarity: 1 } } });
    const n = normalizeOutputDevices(JSON.parse(JSON.stringify(raw)))!;
    expect(n.profiles['out-a'].calibration).toEqual({ enabled: true, channels: { SAT01: { trimDb: 0, delayMs: 30, polarity: 1 } } });
    expect(setDevicePort(n, 'SAT01', 25).profiles['out-a'].calibration).toBeUndefined();
    expect(setCalibration(n, null).profiles['out-a'].calibration).toBeUndefined();
  });
});
