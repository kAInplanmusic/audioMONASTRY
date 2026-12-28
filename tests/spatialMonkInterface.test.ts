import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MonkInterfaceLink, monkInterfaceRoom, type MonkInterfaceSource } from '../src/audio/spatial/monkInterface';
import { roomMonitorPlan } from '../src/core/spatial/v2/roomMonitorPlan';
import { DEFAULT_ROOM_SETUP, type SpatialRoomSetup } from '../src/core/spatial/v2/roomSetup';
import type { PostRouterSnapshot } from '../src/core/spatial/v2/postRouterMeter';
import { VSO_BLOCK, type VirtualSpatialOutputConsumer } from '../src/core/spatial/v2/virtualSpatialOutput';

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0; bufferedAmount = 0; binaryType = ''; closed = false;
  sent: (string | ArrayBuffer)[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(d: string | Float32Array): void { this.sent.push(typeof d === 'string' ? d : d.slice().buffer as ArrayBuffer); }
  close(): void { this.closed = true; this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.(); }
  tell(m: unknown): void { this.onmessage?.({ data: JSON.stringify(m) }); }
}
const last = () => FakeSocket.all[FakeSocket.all.length - 1];
const plan = (satellites: SpatialRoomSetup['satellites'], patch: Partial<SpatialRoomSetup> = {}) =>
  roomMonitorPlan({ ...DEFAULT_ROOM_SETUP, satellites, ...patch })!;

function fakeSource() {
  const consumers = new Set<VirtualSpatialOutputConsumer>();
  let meter: ((s: PostRouterSnapshot) => PostRouterSnapshot) | null = null;
  const source: MonkInterfaceSource = {
    subscribeVirtualOutput: (c) => { consumers.add(c); return () => { consumers.delete(c); }; },
    setDeviceMeter: (m) => { meter = m; },
  };
  return { source, consumers, meter: () => meter };
}
const snapshot = (n: number): PostRouterSnapshot => ({
  sequence: 1, sampleRate: 48000, frameLength: 1920, endFrame: 0, underruns: 0, latencyMs: 1,
  channels: Array.from({ length: n }, (_, channel) => ({ channel, peak: 0.9, rms: 0.5, active: true, clipped: false,
    muted: channel === 1, disconnected: false, unassigned: false })),
});
const meterMessage = (n: number, on: number) => ({ type: 'meter', latencyMs: 85, underruns: 2,
  peak: Array.from({ length: n }, (_, c) => (c === on ? 0.25 : 0)), rms: Array.from({ length: n }, (_, c) => (c === on ? 0.1 : 0)),
  active: Array.from({ length: n }, (_, c) => c === on), clipped: Array(n).fill(false) });

describe('MONK Interface (virtuelles Testgerät)', () => {
  beforeEach(() => { FakeSocket.all = []; vi.useFakeTimers(); vi.stubGlobal('WebSocket', FakeSocket); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const LINUX = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140' };
  it('erscheint als Soundkarte, sobald das Programm antwortet, und verschwindet danach', () => {
    vi.stubGlobal('navigator', LINUX);
    const link = new MonkInterfaceLink();
    expect(FakeSocket.all).toHaveLength(0); // ohne offene Liste keine Suche
    const stop = link.watch();
    last().open(); last().tell({ type: 'hello', version: 1 });
    expect(link.getState()).toMatchObject({ available: true, enabled: false, status: 'off' });
    expect(last()).toMatchObject({ closed: true, sent: [] }); // Suche belegt die Karte nicht
    vi.advanceTimersByTime(3000);
    expect(FakeSocket.all).toHaveLength(2);
    last().onclose!();
    expect(link.getState().available).toBe(false);
    stop();
    vi.advanceTimersByTime(20000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it.each(['Windows NT 10.0', 'Macintosh; Intel Mac OS X', 'Linux; Android 16'])('sucht nicht auf fremden Systemen (%s)', (os) => {
    vi.stubGlobal('navigator', { userAgent: `Mozilla/5.0 (${os})` });
    new MonkInterfaceLink().watch();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('gewählt: fordert die Raumausgabe erst an, wenn die Karte da ist, und findet sie nach einem Neustart wieder', () => {
    const link = new MonkInterfaceLink(); const f = fakeSource();
    link.setEnabled(true);
    expect(link.isWanted()).toBe(false);
    last().onclose!();
    vi.advanceTimersByTime(3000);
    last().open(); last().tell({ type: 'hello' });
    expect(link.isWanted()).toBe(true);
    link.attach(f.source, plan(16), 48000);
    last().open(); last().tell({ type: 'hello' }); last().tell({ type: 'opened', channels: 16, sampleRate: 48000 });
    expect(link.getState().status).toBe('connected');
    last().tell({ type: 'device-lost', reason: 'umgestellt' });
    expect(link.isWanted()).toBe(true); // kurzes Umstellen reißt den Monitor nicht ab
    vi.advanceTimersByTime(2000);
    last().onclose!(); // Programm beendet
    expect(link.isWanted()).toBe(false);
    link.detach();
    vi.advanceTimersByTime(3000);
    last().open(); last().tell({ type: 'hello' });
    expect(link.isWanted()).toBe(true);
    link.setEnabled(false);
    expect(link.isWanted()).toBe(false);
    const n = FakeSocket.all.length;
    vi.advanceTimersByTime(20000);
    expect(FakeSocket.all).toHaveLength(n);
  });

  it('ist standardmäßig aus und öffnet keine Verbindung', () => {
    const link = new MonkInterfaceLink();
    link.attach(fakeSource().source, plan(16), 48000);
    expect(FakeSocket.all).toHaveLength(0);
    expect(link.getState().status).toBe('off');
  });

  it.each([12, 16, 24, 32] as const)('%i Kanäle: jeder Gerätekanal liegt planar an seinem Platz', (n) => {
    const link = new MonkInterfaceLink(); const f = fakeSource();
    link.setEnabled(true); link.attach(f.source, plan(n, { subs: 2 }), 48000);
    last().open();
    expect(JSON.parse(last().sent[0] as string)).toMatchObject({ type: 'open', version: 1, channels: n, sampleRate: 48000 });
    expect(f.consumers.size).toBe(0); // kein Audio vor der Zusage des Geräts
    last().tell({ type: 'opened', channels: n, sampleRate: 48000 });
    expect(link.getState()).toMatchObject({ status: 'connected', channels: n });
    // Zwei zusätzliche Sub-Kanäle dürfen nicht im Gerätestrom auftauchen.
    for (let b = 0; b < 4; b++) {
      const channels = Array.from({ length: n + 2 }, (_, c) => new Float32Array(VSO_BLOCK).fill(c + b / 10));
      for (const c of f.consumers) c({ sequence: b, endFrame: 0, channels });
    }
    expect(last().sent).toHaveLength(2);
    const buf = last().sent[1] as ArrayBuffer;
    expect([...new Uint32Array(buf, 0, 4)]).toEqual([0x314b4e4d, n, 512, 0]);
    expect(buf.byteLength).toBe(16 + n * 512 * 4);
    const pcm = new Float32Array(buf, 16);
    for (let c = 0; c < n; c++) for (let b = 0; b < 4; b++) expect(pcm[c * 512 + b * 128 + 5]).toBeCloseTo(c + b / 10, 5);
  });

  it('zeigt die Rückmeldung des Geräts am richtigen Lautsprecher, Mute-Status bleibt', () => {
    const ids = plan(16).speakerIds;
    // Bus 0 → Ausgang 6, Bus 1 → Ausgang 1; Rest nicht zugeordnet.
    const p = plan(16, { deviceMap: { [ids[0]]: 5, [ids[1]]: 0 } });
    const room = monkInterfaceRoom(p);
    expect(room.speakers[5]?.id).toBe(ids[0]);
    expect(room.speakers.filter(Boolean)).toHaveLength(2);
    const link = new MonkInterfaceLink(); const f = fakeSource();
    link.setEnabled(true); link.attach(f.source, p, 48000);
    last().open(); last().tell({ type: 'opened', channels: 16, sampleRate: 48000 }); last().tell(meterMessage(16, 5));
    const out = f.meter()!(snapshot(16));
    expect(out).toMatchObject({ latencyMs: 85, underruns: 2 });
    expect(out.channels.filter((c) => c.active).map((c) => c.channel)).toEqual([0]);
    expect(out.channels[0].peak).toBe(0.25);
    expect(out.channels[1].muted).toBe(true);
  });

  it('ausbleibende Rückmeldung leuchtet nie weiter', () => {
    const link = new MonkInterfaceLink(); const f = fakeSource();
    link.setEnabled(true); link.attach(f.source, plan(12), 48000);
    last().open(); last().tell({ type: 'opened', channels: 12, sampleRate: 48000 }); last().tell(meterMessage(12, 3));
    vi.advanceTimersByTime(1500);
    const out = f.meter()!(snapshot(12));
    expect(out.channels.every((c) => !c.active && c.disconnected && c.peak === 0)).toBe(true);
  });

  it('Geräteverlust: kein Audio mehr, interne Anzeige zurück, neuer Versuch', () => {
    const link = new MonkInterfaceLink(); const f = fakeSource();
    link.setEnabled(true); link.attach(f.source, plan(24), 48000);
    last().open(); last().tell({ type: 'opened', channels: 24, sampleRate: 48000 });
    expect(f.consumers.size).toBe(1);
    const before = FakeSocket.all.length;
    last().tell({ type: 'device-lost', reason: 'Gerät wurde abgezogen' });
    expect(f.consumers.size).toBe(0);
    expect(f.meter()).toBeNull();
    expect(link.getState()).toMatchObject({ status: 'connecting', notice: 'Gerät wurde abgezogen' });
    vi.advanceTimersByTime(2100);
    expect(FakeSocket.all).toHaveLength(before + 1);
    link.setEnabled(false);
    expect(last().closed).toBe(true);
    vi.advanceTimersByTime(10000);
    expect(FakeSocket.all).toHaveLength(before + 1);
    expect(link.getState()).toMatchObject({ status: 'off', enabled: false });
  });

  it('Rückstau baut keinen Verzug auf, die Lücke bleibt an der Nummer erkennbar', () => {
    const link = new MonkInterfaceLink(); const f = fakeSource();
    link.setEnabled(true); link.attach(f.source, plan(12), 48000);
    last().open(); last().tell({ type: 'opened', channels: 12, sampleRate: 48000 });
    const channels = Array.from({ length: 12 }, () => new Float32Array(VSO_BLOCK));
    const message = () => { for (let b = 0; b < 4; b++) for (const c of f.consumers) c({ sequence: b, endFrame: 0, channels }); };
    message(); last().bufferedAmount = 1e9; message(); last().bufferedAmount = 0; message();
    const seqs = last().sent.slice(1).map((b) => new Uint32Array(b as ArrayBuffer, 0, 4)[3]);
    expect(seqs).toEqual([0, 2]);
  });
});
