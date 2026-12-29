import { describe, expect, it } from 'vitest';
import {
  DEMO_MAX_RADIUS, DEMO_MOTION_OPTIONS, demoPositionAt, demoPositionAtPhase, fillDemoMotionBlock,
  isMovingDemo, normalizeDemoMotion, soloTarget, startDemo, type DemoMotionKind,
} from '../src/core/spatial/v2/demoMotion';
import { normalizeRoomSetup, planRoomLayout } from '../src/core/spatial/v2/roomSetup';

const MOVING: DemoMotionKind[] = ['front-back', 'left-right', 'circle', 'diagonal', 'square', 'figure-eight'];
const ROOMS = [{ widthM: 4, depthM: 12 }, { widthM: 12, depthM: 4 }, { widthM: 8, depthM: 8 }];

describe('spatialMONK Demo-Steuerung (reines Bewegungsmodul)', () => {
  it('bietet alle geforderten Knöpfe', () => {
    expect(DEMO_MOTION_OPTIONS.map((o) => o.kind).sort()).toEqual([
      'circle', 'diagonal', 'figure-eight', 'front', 'front-back', 'left', 'left-right', 'off', 'rear', 'right', 'solo', 'square',
    ]);
  });

  it('FRONT/REAR/LEFT/RIGHT liegen an der richtigen Wand', () => {
    const r = { widthM: 4, depthM: 12 };
    const at = (k: DemoMotionKind) => demoPositionAt(startDemo(k, 'channel1', 0, { radius: 0.9 }), r, 3)!;
    expect(at('front')).toEqual({ x: 0, y: 5.4 });
    expect(at('rear')).toEqual({ x: 0, y: -5.4 });
    expect(at('left').x).toBeCloseTo(-1.8);
    expect(at('right').x).toBeCloseTo(1.8);
  });

  it.each(MOVING)('%s schließt ohne Sprung am Schleifenende und bleibt im Raum', (kind) => {
    for (const room of ROOMS) {
      const a = { x: 0, y: 0 }, b = { x: 0, y: 0 };
      demoPositionAtPhase(kind, room, DEMO_MAX_RADIUS, 0, a);
      demoPositionAtPhase(kind, room, DEMO_MAX_RADIUS, 1, b);
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-9);
      const p = { x: 0, y: 0 };
      for (let i = 0; i <= 1000; i++) {
        demoPositionAtPhase(kind, room, DEMO_MAX_RADIUS, i / 1000, p);
        expect(Math.abs(p.x)).toBeLessThanOrEqual(room.widthM / 2);
        expect(Math.abs(p.y)).toBeLessThanOrEqual(room.depthM / 2);
      }
    }
  });

  it.each(MOVING)('%s: block-genaue Bahn ist sample-stetig, auch über die Schleifengrenze', (kind) => {
    const room = { widthM: 12, depthM: 4 };
    const state = startDemo(kind, 'channel1', 0, { periodSec: 2, radius: DEMO_MAX_RADIUS });
    const sr = 48000, frames = 128;
    const x = new Float32Array(frames), y = new Float32Array(frames);
    // Maximaler Weg je Sample: Umfang des Begrenzungsrechtecks (×2 für Acht) / Samples je Periode.
    const bound = (2 * (room.widthM + room.depthM) * 2) / (state.periodSec * sr) * 1.01;
    let prev: { x: number; y: number } | null = null;
    // Blöcke um die Schleifengrenze (t = 2 s) herum.
    for (let start = 2 - 4 * frames / sr; start < 2 + 4 * frames / sr; start += frames / sr) {
      expect(fillDemoMotionBlock(state, room, start, sr, x, y)).toBe(true);
      for (let i = 0; i < frames; i++) {
        if (prev) expect(Math.hypot(x[i] - prev.x, y[i] - prev.y)).toBeLessThan(bound + 1e-5);
        prev = { x: x[i], y: y[i] };
      }
    }
  });

  it('Solo nur auf vorhandenem Satelliten im Raum, nie auf Sub oder unbekannt', () => {
    const room = normalizeRoomSetup({ version: 1, widthM: 4, depthM: 12, satellites: 12, subs: 2 });
    const layout = planRoomLayout(room);
    const sat = layout.speakers.find((s) => s.role === 'satellite')!;
    const sub = layout.speakers.find((s) => s.role === 'subwoofer')!;
    expect(soloTarget(startDemo('solo', 'channel1', 0, { soloSpeakerId: sat.id }), room, layout.speakers)).toEqual(sat.positionM);
    expect(soloTarget(startDemo('solo', 'channel1', 0, { soloSpeakerId: sub.id }), room, layout.speakers)).toBeNull();
    expect(soloTarget(startDemo('solo', 'channel1', 0, { soloSpeakerId: 'nope' }), room, layout.speakers)).toBeNull();
    const outside = layout.speakers.map((s) => s.id === sat.id ? { ...s, positionM: { x: 99, y: 0 } } : s);
    expect(soloTarget(startDemo('solo', 'channel1', 0, { soloSpeakerId: sat.id }), room, outside)).toBeNull();
    expect(normalizeDemoMotion({ kind: 'solo', sourceId: 'channel1' }).kind).toBe('off');
  });

  it('normalisiert ungültige Session-Stände fail-safe und begrenzt Periode/Radius', () => {
    expect(normalizeDemoMotion(null).kind).toBe('off');
    expect(normalizeDemoMotion({ kind: 'warp', sourceId: 'channel1' }).kind).toBe('off');
    expect(normalizeDemoMotion({ kind: 'circle' }).kind).toBe('off');
    const s = normalizeDemoMotion({ kind: 'circle', sourceId: 'channel1', periodSec: 0.01, radius: 5, startedAtMs: -3 });
    expect(s).toMatchObject({ kind: 'circle', periodSec: 2, radius: DEMO_MAX_RADIUS, startedAtMs: 0 });
    expect(isMovingDemo('front')).toBe(false);
    expect(demoPositionAt(normalizeDemoMotion(null), { widthM: 4, depthM: 4 }, 1)).toBeNull();
  });

  it('gleiche Session-Zeit ergibt auf jedem Client dieselbe Position', () => {
    const st = startDemo('figure-eight', 'channel3', 1_000_000, { periodSec: 7 });
    const room = { widthM: 4, depthM: 12 };
    const a = demoPositionAt(normalizeDemoMotion(JSON.parse(JSON.stringify(st))), room, 12.345);
    expect(demoPositionAt(st, room, 12.345)).toEqual(a);
  });
});
