import { describe, expect, it } from 'vitest';
import { startDemo } from '../src/core/spatial/v2/demoMotion';
import { PlanPanner } from '../src/core/spatial/v2/panLaw';
import { audienceGrid, evaluatePanLaw } from '../src/core/spatial/v2/panQuality';
import { roomMonitorPlan } from '../src/core/spatial/v2/roomMonitorPlan';
import { DEFAULT_ROOM_SETUP, type SpatialRoomSetup } from '../src/core/spatial/v2/roomSetup';
import { V2PreStereoSpatialBus, type SpatialTapSource } from '../src/core/spatial/v2/v2PreStereoSpatialBus';

const plan = (p: Partial<SpatialRoomSetup>) => roomMonitorPlan({ ...DEFAULT_ROOM_SETUP, ...p })!.plan;
const LAWS = ['dbap', 'hoa2d'] as const;
const Q = 128, SR = 48000;

function rig(p: Partial<SpatialRoomSetup>) {
  const tap = new Float32Array(Q).fill(1);
  const studio: SpatialTapSource = { monitorPlan: { mainMonitorGain: 1, cueGain: 0 },
    gains: new Map([['channel1', { outputs: [{ buffer: [tap] }] }]]), cueGains: new Map() };
  const bus = new V2PreStereoSpatialBus(plan(p));
  return { bus, render: () => bus.renderFromProcessedGraph(studio, Q).map((c) => Float32Array.from(c)) };
}

describe('spatialMONK: DBAP und Ambisonics 2D (SP-P2-02)', () => {
  it.each(LAWS)('%s: konstante Energie und richtige Richtung für 12 bis 32 Lautsprecher', (law) => {
    for (const satellites of [12, 16, 24, 32] as const) for (const [widthM, depthM] of [[8, 8], [4, 12]]) {
      const pl = plan({ satellites, widthM, depthM, panLaw: law });
      const panner = new PlanPanner(pl), g = new Float64Array(satellites);
      expect(panner.spread).toBe(true);
      for (let deg = 0; deg < 360; deg += 5) {
        const a = deg * Math.PI / 180;
        panner.gainsInto(Math.sin(a) * 2, Math.cos(a) * 2, g);
        expect(g.reduce((s, x) => s + x * x, 0)).toBeCloseTo(1, 9);
        // HOA ordnet nach Winkel: Energievektor zeigt auf die Quelle.
        if (law === 'hoa2d') {
          let ex = 0, ey = 0;
          pl.satellites.forEach((s, i) => { const b = s.azimuthDeg * Math.PI / 180; ex += g[i] ** 2 * Math.sin(b); ey += g[i] ** 2 * Math.cos(b); });
          const err = Math.abs(((Math.atan2(ex, ey) - a) * 180 / Math.PI + 540) % 360 - 180);
          expect(err, `${satellites} LS, ${widthM}×${depthM} m, ${deg}°`).toBeLessThan(widthM === depthM ? 8 : 25);
        }
      }
    }
  });
  it('HOA: am Hörplatz ohne Richtung, sonst stetig rund um den Kreis', () => {
    const panner = new PlanPanner(plan({ satellites: 16, panLaw: 'hoa2d' }));
    const g = new Float64Array(16), prev = new Float64Array(16);
    panner.gainsInto(0, 0, g);
    expect(Math.min(...g)).toBeGreaterThan(0);
    panner.gainsInto(0, 1, prev);
    for (let i = 1; i <= 3600; i++) {
      const a = i / 3600 * 2 * Math.PI;
      panner.gainsInto(Math.sin(a), Math.cos(a), g);
      g.forEach((x, k) => expect(Math.abs(x - prev[k])).toBeLessThan(0.01));
      prev.set(g);
    }
  });
  it('DBAP: der nächste Lautsprecher ist der lauteste, auch bei Quellen im Raum', () => {
    const pl = plan({ satellites: 16, panLaw: 'dbap' }), panner = new PlanPanner(pl), g = new Float64Array(16);
    for (const [x, y] of [[3, 3.5], [-1, 2], [0.5, -3]]) {
      panner.gainsInto(x, y, g);
      const d = pl.satellites.map((s) => Math.hypot(s.positionM.x - x, s.positionM.y - y));
      expect(g.indexOf(Math.max(...g))).toBe(d.indexOf(Math.min(...d)));
    }
  });
  it.each(LAWS)('%s im Bus: Quelle springt ohne Knacks, Demo-Kreis bleibt sample-stetig und energietreu', (law) => {
    const { bus, render } = rig({ satellites: 16, panLaw: law });
    bus.setTrackPosition('channel1', { x: 0, y: 3 });
    render();
    let last = render().map((c) => c[Q - 1]);
    const check = (limit: number) => {
      const out = render();
      out.forEach((c, k) => { for (let i = 0, p = last[k]; i < Q; p = c[i++]) expect(Math.abs(c[i] - p)).toBeLessThan(limit); });
      last = out.map((c) => c[Q - 1]);
      return last.reduce((s, x) => s + x * x, 0);
    };
    bus.setTrackPosition('channel1', { x: 0, y: -3 });
    expect(check(2 / Q)).toBeCloseTo(1, 5);
    bus.setDemoMotion('channel1', startDemo('circle', 'channel1', 0, { periodSec: 2 }), { widthM: 8, depthM: 8 }, 0, SR);
    for (let b = 0; b < 800; b++) expect(check(2 / Q)).toBeCloseTo(1, 4);
    bus.setDemoMotion('channel1', null, null, 0, SR);
    check(2 / Q);
  });
  it('Wechsel des Verfahrens blendet um', () => {
    const { bus, render } = rig({ satellites: 16 });
    bus.setTrackPosition('channel1', { x: 2, y: 3 });
    render();
    const before = render().map((c) => c[Q - 1]);
    bus.setPlan(plan({ satellites: 16, panLaw: 'hoa2d' }));
    render().forEach((c, k) => expect(Math.abs(c[0] - before[k])).toBeLessThan(2 / Q));
  });
  it('Flächen-Verfahren sind breiter als Paare (Preis der Hüllung)', () => {
    const pl = plan({ satellites: 16 }), pos = audienceGrid(pl);
    const re = (l: Parameters<typeof evaluatePanLaw>[1]) => evaluatePanLaw(pl, l, pos, 5).center.meanRe;
    expect(re('hoa2d')).toBeLessThan(re('vbap2d'));
    expect(re('dbap')).toBeLessThan(re('vbap2d'));
  });
});
