// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { measureIsolated } from './isolatedMeasure';

describe('spatialMONK Kopfhörer-Monitor: Rechenzeit', () => {
  it('32 Kanäle mit eigenem Kopf und Raum bleiben weit unter Echtzeit', async () => {
    const load = await measureIsolated<number>(`
import { readFileSync } from 'node:fs';
import * as hdf5 from 'jsfive';
import { hrirSetFromSofa } from '../src/core/spatial/v2/hrir/sofaHrirSet';
import { BinauralHrirConvolver } from '../src/core/spatial/v2/hrir/binauralHrirConvolver';
import { MonitorRoomStage } from '../src/core/spatial/v2/monitorRoom';
import { planClubSpeakers } from '../src/core/spatial/v2/clubPlanner';
import { assignSpatialOutputChannels } from '../src/core/spatial/v2/channelMapping';
const b = readFileSync('tests/fixtures/hrir-test.sofa');
const sofa = new hdf5.File(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), 'test');
const conv = new BinauralHrirConvolver(32, 48000, 128, { hrirSet: hrirSetFromSofa(sofa, 48000) });
const plan = assignSpatialOutputChannels(planClubSpeakers({ widthM: 8, depthM: 6, satellites: 32, subwoofers: 0 }));
const stage = new MonitorRoomStage(32, 48000);
conv.setDirections(new Array(32).fill(0).map((_, i) => i * 11), new Array(32).fill(0.17), true);
stage.configure(plan, 0); stage.setAmount(1);
const input = Array.from({ length: 32 }, (_, c) => new Float32Array(128).map((_v, n) => Math.sin(n + c)));
const once = () => { const [l, r] = conv.process(input); stage.addInto(input, l, r, 128); };
for (let i = 0; i < 300; i++) once();
const t0 = performance.now(); for (let i = 0; i < 1000; i++) once();
report((performance.now() - t0) / 1000 / (128 / 48));`);
    console.info(`Last ${(load * 100).toFixed(1)} %`);
    expect(load).toBeGreaterThan(0);
    expect(load).toBeLessThan(0.8);
  }, 90_000);
});
