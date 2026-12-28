import { describe, expect, it } from 'vitest';
import { negotiateSpatialOutput, SpatialOutputRouter, VirtualOutputAdapter, type SpatialChannelCount, type SpatialOutputAdapter } from '../src/core/spatial/v2/outputAdapter';
import { channelProbeBlocks, playChannelProbe } from '../src/core/spatial/v2/channelProbe';
import { WebAudioSpatialOutput, type SinkAudioContext } from '../src/audio/spatial/webAudioSpatialOutput';
import { FakeSinkContext, MOCK_DEVICES, MockDevice } from './helpers/spatialDeviceMocks';

const DEVICE = { key: 'out-usb-32', label: 'USB 32', deviceId: 'dev-1' };
function webAudio(sinks: Record<string, number> = { 'dev-1': 32 }) {
  const contexts: FakeSinkContext[] = [];
  const adapter = new WebAudioSpatialOutput(DEVICE, (rate) => {
    const ctx = new FakeSinkContext(rate, sinks); contexts.push(ctx); return ctx as unknown as SinkAudioContext;
  });
  return { adapter, contexts };
}
const reversed = (n: number) => Array.from({ length: n }, (_, i) => n - 1 - i);
const request = (deviceId: string, sats: SpatialChannelCount, subs: 0 | 1 | 2, map = reversed(sats + subs)) =>
  ({ deviceId, logicalChannels: sats, subs, sampleRate: 48000, blockSize: 128, channelMap: map });
const constant = (n: number) => Array.from({ length: n }, (_, i) => new Float32Array(128).fill((i + 1) / 64));

const cases: [string, () => SpatialOutputAdapter, SpatialChannelCount, 0 | 1 | 2, string][] = [
  ['virtuell 32+2', () => new VirtualOutputAdapter(), 32, 2, 'f32'],
  ['Mock USB 32', () => new MockDevice(MOCK_DEVICES.usb32), 32, 0, 's32'],
  ['Mock LAN 32', () => new MockDevice(MOCK_DEVICES.lan32), 32, 0, 's24'],
  ['Mock 34 diskret', () => new MockDevice(MOCK_DEVICES.discrete34), 32, 2, 'f32'],
  ['Browser-Gerät 32', () => webAudio().adapter, 24, 2, 'f32'],
];

describe.each(cases)('Vertrag: %s', (_name, create, sats, subs, format) => {
  it('prüfen → aushandeln → öffnen → schreiben → messen → freigeben', async () => {
    const adapter = create();
    const [cap] = await adapter.probe();
    const config = negotiateSpatialOutput(request(cap.id, sats, subs), cap);
    expect(config.format).toBe(format);
    await expect(adapter.write(constant(sats + subs))).rejects.toThrow('not open');
    await adapter.open(config);
    await expect(adapter.open(config)).rejects.toThrow('already open');
    await adapter.write(constant(sats + subs));
    expect(adapter.stats()).toMatchObject({ blocks: 1, underruns: 0 });
    expect(adapter.stats().peaks[sats + subs - 1]).toBeCloseTo((sats + subs) / 64);
    await expect(adapter.write(constant(sats + subs - 1))).rejects.toThrow('dimensions');
    const broken = constant(sats + subs); broken[3][5] = Number.NaN;
    await expect(adapter.write(broken)).rejects.toThrow('Nonfinite');
    await adapter.close();
    await adapter.close();
    await expect(adapter.write(constant(sats + subs))).rejects.toThrow('not open');
  });

  it('lehnt falsches Gerät, fremde Rate, Lücken und Doppelbelegung ab', async () => {
    const [cap] = await create().probe();
    const width = sats + subs;
    const bad = (patch: object) => () => negotiateSpatialOutput({ ...request(cap.id, sats, subs), ...patch }, cap);
    expect(bad({ deviceId: 'anderes' })).toThrow('mismatched');
    expect(bad({ sampleRate: 32000 })).toThrow('sample rate');
    expect(bad({ channelMap: [null, ...reversed(width).slice(1)] })).toThrow('Incomplete');
    expect(bad({ channelMap: [0, ...reversed(width).slice(1)] })).toThrow('colliding');
    expect(() => negotiateSpatialOutput(request(cap.id, sats, subs), { ...cap, online: false })).toThrow('unavailable');
    expect(() => negotiateSpatialOutput(request(cap.id, sats, subs), { ...cap, maxDiscreteChannels: width - 1 })).toThrow('required channels');
  });
});

describe('Grenzen der Geräte', () => {
  it('32 Satelliten plus Subs passen nicht auf 32 Anschlüsse, wohl aber auf 34', () => {
    expect(() => negotiateSpatialOutput(request('mock-usb-32', 32, 2), MOCK_DEVICES.usb32)).toThrow('32 of 34');
    expect(negotiateSpatialOutput(request('mock-34', 32, 2), MOCK_DEVICES.discrete34).channelMap[33]).toBe(0);
  });
  it('Netzwerkgerät nur mit eingerasteter Uhr', () => {
    for (const clockLocked of [false, undefined])
      expect(() => negotiateSpatialOutput(request('mock-lan-32', 32, 0), { ...MOCK_DEVICES.lan32, clockLocked })).toThrow('clock');
  });
  it('jeder logische Kanal landet auf genau seinem Anschluss', async () => {
    const device = new MockDevice(MOCK_DEVICES.discrete34);
    await device.open(negotiateSpatialOutput(request('mock-34', 32, 2), device.cap));
    await device.write(constant(34));
    device.ports.forEach((p, port) => expect(p[0]).toBeCloseTo((34 - port) / 64));
  });
  it('Router gibt ein verlorenes Gerät frei und weicht nicht aus', async () => {
    const device = new MockDevice(MOCK_DEVICES.usb32);
    const router = new SpatialOutputRouter();
    await router.activate(device, negotiateSpatialOutput(request('mock-usb-32', 32, 0), device.cap));
    device.cap = { ...device.cap, online: false };
    await expect(router.send(constant(32))).rejects.toThrow('lost');
    expect(device.closed).toBe(1);
    expect(router.stats()).toBeNull();
    await expect(router.send(constant(32))).rejects.toThrow('No active');
  });
});

describe('Browser-Gerät (Web Audio)', () => {
  it('spielt diskret, lückenlos und zählt Aussetzer', async () => {
    const { adapter, contexts } = webAudio();
    const [cap] = await adapter.probe();
    expect(contexts[0].state).toBe('closed');
    await adapter.open(negotiateSpatialOutput(request(cap.id, 12, 0), cap));
    const ctx = contexts[1];
    expect(ctx.destination).toMatchObject({ channelCount: 32, channelCountMode: 'explicit', channelInterpretation: 'discrete' });
    await adapter.write(constant(12)); await adapter.write(constant(12));
    expect(ctx.played[1].when - ctx.played[0].when).toBeCloseTo(128 / 48000);
    expect(ctx.played[0].channels).toHaveLength(32);
    expect(ctx.played[0].channels[11][0]).toBeCloseTo(1 / 64);
    expect(ctx.played[0].channels[12][0]).toBe(0);
    ctx.currentTime = 1;
    await adapter.write(constant(12));
    expect(adapter.stats().underruns).toBe(1);
    expect(adapter.stats().latencyMs).toBeCloseTo(80);
    ctx.sinkId = '';
    await expect(adapter.write(constant(12))).rejects.toThrow('lost');
    await adapter.close();
    expect(ctx.state).toBe('closed');
  });
  it('fehlendes Gerät und Browser ohne Geräteauswahl scheitern und lassen keinen Kontext offen', async () => {
    const gone = webAudio({});
    await expect(gone.adapter.probe()).rejects.toThrow('NotFoundError');
    expect(gone.contexts[0].state).toBe('closed');
    const old = new FakeSinkContext(48000, {});
    (old as { setSinkId?: unknown }).setSinkId = undefined;
    await expect(new WebAudioSpatialOutput(DEVICE, () => old as unknown as SinkAudioContext).probe()).rejects.toThrow('nicht wählen');
    expect(old.state).toBe('closed');
  });
  it('mehr als 32 Kanäle meldet der Browser-Weg nie', async () => {
    const [cap] = await webAudio({ 'dev-1': 64 }).adapter.probe();
    expect(cap.maxDiscreteChannels).toBe(32);
  });
});

describe('Testton', () => {
  const config = negotiateSpatialOutput(request('mock-34', 32, 2), MOCK_DEVICES.discrete34);
  it('liegt nur auf dem gewählten Kanal, bleibt leise und beginnt und endet bei null', () => {
    for (const channel of [0, 33]) {
      const blocks = channelProbeBlocks(config, channel);
      const peak = (c: number) => Math.max(...blocks.map((b) => Math.max(...b[c].map(Math.abs))));
      expect(20 * Math.log10(peak(channel))).toBeCloseTo(-30, 0);
      for (let c = 0; c < 34; c++) if (c !== channel) expect(peak(c)).toBe(0);
      expect(blocks[0][channel][0]).toBe(0);
      expect(Math.abs(blocks.at(-1)![channel][127])).toBeLessThan(1e-3);
    }
    expect(() => channelProbeBlocks(config, 0, -6)).toThrow('Unsafe');
    expect(() => channelProbeBlocks(config, 0, -30, 5000)).toThrow('Unsafe');
    expect(() => channelProbeBlocks(config, 34)).toThrow('Invalid probe channel');
  });
  it('schließt das Gerät auch bei Abbruch und Verlust', async () => {
    const device = new MockDevice(MOCK_DEVICES.discrete34);
    const abort = new AbortController();
    const running = playChannelProbe(device, config, 0, abort.signal);
    setTimeout(() => abort.abort(), 5);
    await running;
    expect([device.opened, device.closed]).toEqual([1, 1]);
    const lost = new MockDevice(MOCK_DEVICES.discrete34);
    const open = lost.open.bind(lost);
    lost.open = async (c) => { await open(c); lost.cap = { ...lost.cap, online: false }; };
    await expect(playChannelProbe(lost, config, 0, new AbortController().signal)).rejects.toThrow('lost');
    expect(lost.closed).toBe(1);
  });
});
