import {describe,it,expect,vi} from 'vitest';
import {planClubSpeakers} from '../src/core/spatial/v2/clubPlanner';
import {VirtualBinauralMonitorProcessor} from '../src/audio/worklets/virtualBinauralMonitorProcessor';
import {createSpatialMeterRing,PostRouterMeterReader} from '../src/core/spatial/v2/postRouterMeter';
describe('spatial monitor actual PCM meter telemetry',()=>{
 it('writes throttled 32-channel peak and RMS from real input samples into the bounded ring',()=>{
  const p=new VirtualBinauralMonitorProcessor();
  const send=vi.fn();p.port.postMessage=send;
  p.port.onmessage?.({data:{type:'configure',plan:planClubSpeakers({widthM:8,depthM:8,satellites:32})}} as MessageEvent);
  const ring=createSpatialMeterRing(32,48000,false);
  const reader=new PostRouterMeterReader(ring);
  p.port.onmessage?.({data:{type:'meter-ring',ring}} as MessageEvent);
  p.port.onmessage?.({data:{type:'meter-enabled',enabled:true}} as MessageEvent);
  const input=Array.from({length:32},()=>[new Float32Array(128)]);
  input[7][0].fill(0.25);
  const output=[[new Float32Array(128),new Float32Array(128)]];
  const blocks=ring.intervalFrames/128;
  for(let i=0;i<blocks-1;i++)p.process(input,output);
  expect(reader.read()).toBeNull();
  p.process(input,output);
  const snap=reader.read();
  expect(snap).not.toBeNull();
  expect(snap!.channels).toHaveLength(32);
  expect(snap!.frameLength).toBe(1920);
  expect(snap!.channels[7].peak).toBeCloseTo(0.25);
  expect(snap!.channels[7].rms).toBeCloseTo(0.25);
  expect(snap!.channels[6].peak).toBe(0);
  expect(snap!.channels[6].rms).toBe(0);
  // Kein PCM über den MessagePort aus dem Render-Callback.
  expect(send.mock.calls.some(([m])=>m.type==='spatial-meter')).toBe(false);
 });
 it('does not write meter snapshots when disabled',()=>{
  const p=new VirtualBinauralMonitorProcessor();
  const send=vi.fn();p.port.postMessage=send;
  p.port.onmessage?.({data:{type:'configure',plan:planClubSpeakers({widthM:8,depthM:8,satellites:12})}} as MessageEvent);
  const ring=createSpatialMeterRing(12,48000,false);
  const reader=new PostRouterMeterReader(ring);
  p.port.onmessage?.({data:{type:'meter-ring',ring}} as MessageEvent);
  const input=Array.from({length:12},()=>[new Float32Array(128).fill(0.1)]);
  const output=[[new Float32Array(128),new Float32Array(128)]];
  for(let i=0;i<32;i++)p.process(input,output);
  expect(reader.read()).toBeNull();
  expect(send.mock.calls.some(([m])=>m.type==='spatial-meter')).toBe(false);
 });
});
