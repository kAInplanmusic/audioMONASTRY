import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import {
  migrateRackObjects, normalizeRoomSetup, planRoomLayout, routingIssueIds, setSourceFromNormalized, sourceNormalized,
} from '../src/core/spatial/v2/roomSetup';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { V2PreStereoSpatialBus } from '../src/core/spatial/v2/v2PreStereoSpatialBus';
import { planClubSpeakers } from '../src/core/spatial/v2/clubPlanner';

describe('spatialMONK: room.sources ist die einzige Quellposition', () => {
  const room = normalizeRoomSetup({ version: 1, widthM: 4, depthM: 12 });

  it('migriert alte normierte objects in Meter, behält vorhandene Meterwerte, idempotent', () => {
    const withExisting = { ...room, sources: { channel2: { x: 1, y: 1 } } };
    const m = migrateRackObjects(withExisting, {
      channel1: { x: 0.5, y: -1, on: true }, channel2: { x: -1, y: -1, on: false }, channel3: { x: 'a', y: 0, on: true },
    });
    expect(m.room.sources.channel1).toEqual({ x: 1, y: -6 });
    expect(m.room.sources.channel2).toEqual({ x: 1, y: 1 });
    expect(m.room.sources.channel3).toBeUndefined();
    expect(m.enabled).toEqual({ channel1: true, channel2: false, channel3: true });
    expect(m.migrated).toEqual(['channel1']);
    const again = migrateRackObjects(m.room, { channel1: { x: 0.5, y: -1, on: true } });
    expect(again.migrated).toEqual([]);
    expect(again.room).toBe(m.room);
  });

  it('normierte Sicht wird abgeleitet und schreibt in Metern zurück', () => {
    const next = setSourceFromNormalized(room, 'channel1', 1, 0.5);
    expect(next.sources.channel1).toEqual({ x: 2, y: 3 });
    expect(sourceNormalized(next, 'channel1')).toEqual({ x: 1, y: 0.5 });
    expect(setSourceFromNormalized(room, 'channel1', Number.NaN, 0)).toBe(room);
  });

  it('SpatialRack hält keine eigenen Positionen mehr; SpatialScene-Komponente ist entfernt', () => {
    const rack = readFileSync('src/components/am/SpatialRack.tsx', 'utf8');
    expect(rack).not.toMatch(/objects:\s*Record/);
    expect(existsSync('src/components/SpatialScene.tsx')).toBe(false);
    const registry = readFileSync('src/plugins/registry.ts', 'utf8');
    expect(registry).toMatch(/spatial:\s*SpatialRack/);
  });

  it('markiert fehlende Zuordnung und Konflikte als ungültiges Routing', () => {
    const r = normalizeRoomSetup({ version: 1, widthM: 8, depthM: 8, satellites: 12,
      deviceMap: { 'front-1': 0, 'front-2': 0 } });
    const ids = routingIssueIds(planRoomLayout(r));
    expect(ids.has('front-1')).toBe(true);
    expect(ids.has('front-2')).toBe(true);
    expect(ids.size).toBe(12);
    expect(routingIssueIds(planRoomLayout(normalizeRoomSetup({ version: 1 }))).size).toBe(0);
  });
});

describe('V2PreStereoSpatialBus: block-genaue Rampe bei Positionswechsel', () => {
  it('blendet innerhalb eines Blocks vom alten zum neuen Gewicht (kein Sprung)', () => {
    const ctx = { sampleRate: 48000, bufferSize: 128, quantum: 128 / 48000, currentTime: 0 };
    const studio = new V2MonitorGraph(48000, 128);
    const bus = new V2PreStereoSpatialBus(planClubSpeakers({ widthM: 8, depthM: 8, satellites: 16 }));
    studio.setSourceBuffer('channel1', [new Float32Array(128).fill(0.25)]);
    bus.setTrackPosition('channel1', { x: 0, y: 4 });
    studio.render(ctx);
    const first = bus.renderFromProcessedGraph(studio, 128).map((c) => c[127]);
    bus.setTrackPosition('channel1', { x: 0, y: -4 });
    studio.render(ctx);
    const out = bus.renderFromProcessedGraph(studio, 128);
    const level = out.map((c) => Math.abs(c[127]));
    const target = level.indexOf(Math.max(...level));
    const oldCh = first.map(Math.abs).indexOf(Math.max(...first.map(Math.abs)));
    expect(target).not.toBe(oldCh);
    // Erstes Sample nahe am alten Wert, letztes am neuen; Schrittweite klein.
    expect(Math.abs(out[oldCh][0] - first[oldCh])).toBeLessThan(Math.abs(first[oldCh]) * 0.02);
    expect(Math.abs(out[oldCh][127])).toBeLessThan(1e-6);
    for (const c of out) for (let i = 1; i < 128; i++) expect(Math.abs(c[i] - c[i - 1])).toBeLessThan(0.25 / 64);
  });
});
