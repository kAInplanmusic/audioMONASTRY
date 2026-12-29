import {describe,it,expect,vi,beforeEach} from 'vitest';
import {LocalV2SpatialMonitorController} from '../src/audio/spatial/localV2SpatialMonitorController';
import {LocalBinauralMonitor} from '../src/audio/spatial/localBinauralMonitor';
import {planClubSpeakers} from '../src/core/spatial/v2/clubPlanner';
import type {V2LiveSink} from '../src/core/audio/backends/V2LiveSink';

const fakeMonitor={
 connectHeadphones:vi.fn(),disconnectHeadphones:vi.fn(),dispose:vi.fn(),
 attachMeterBridge:vi.fn(),startVirtualOutput:vi.fn(),setHeadYaw:vi.fn(),setHeadphoneVolume:vi.fn(),setMonitorRoom:vi.fn(),setBinaural:vi.fn(),
};
vi.mock('../src/audio/spatial/localBinauralMonitor',()=>({
 LocalBinauralMonitor:{create:vi.fn(async()=>fakeMonitor)}
}));
vi.mock('../src/audio/spatial/connectLocalV2SpatialPcm',()=>({
 connectLocalV2SpatialPcm:vi.fn(async()=>({}))
}));

describe('local V2 spatial headphone lifecycle',()=>{
 const plan=planClubSpeakers({widthM:8,depthM:8,satellites:32});
 let sink:V2LiveSink;
 let dryInsert:ReturnType<typeof vi.fn>;
 let gainNode:{gain:{value:number};connect:ReturnType<typeof vi.fn>;disconnect:ReturnType<typeof vi.fn>;context:unknown};
 beforeEach(()=>{
  vi.clearAllMocks();
  const ctx={sampleRate:48000,destination:null as unknown,
    createGain:vi.fn()};
  ctx.destination={context:ctx};
  gainNode={gain:{value:1},connect:vi.fn(),disconnect:vi.fn(),context:ctx};
  ctx.createGain.mockReturnValue(gainNode);
  dryInsert=vi.fn().mockReturnValue(true);
  sink={isConnected:true,getAudioContext:()=>ctx,setLocalMonitorInsert:dryInsert,
    detachSpatialPcmTransport:vi.fn()} as unknown as V2LiveSink;
 });
 it('mutes dry only after shared PCM is ready, then restores dry on stop',async()=>{
  const controller=new LocalV2SpatialMonitorController(sink);
  await controller.start(plan);
  expect(controller.isActive).toBe(true);
  expect(gainNode.gain.value).toBe(0);
  expect(dryInsert).toHaveBeenCalledWith(gainNode);
  expect(fakeMonitor.connectHeadphones).toHaveBeenCalled();
  expect(fakeMonitor.startVirtualOutput).toHaveBeenCalledWith(plan.subwoofers.length);
  expect(fakeMonitor.setBinaural).toHaveBeenCalledWith(false);
  controller.stop();
  expect(controller.isActive).toBe(false);
  expect(fakeMonitor.disconnectHeadphones).toHaveBeenCalled();
  expect(dryInsert).toHaveBeenLastCalledWith(null);
  expect(gainNode.disconnect).toHaveBeenCalled();
 });
 it('does not mute dry when sink is disconnected',async()=>{
  const disconnected={...sink,isConnected:false} as V2LiveSink;
  const controller=new LocalV2SpatialMonitorController(disconnected);
  await expect(controller.start(plan)).rejects.toThrow();
  expect(dryInsert).not.toHaveBeenCalled();
 });
 it('andere Satellitenzahl: neuer Monitor vor dem Abbau des alten, trockener Weg bleibt stumm',async()=>{
  const ramp={value:1,setValueAtTime:vi.fn(),linearRampToValueAtTime:vi.fn()};
  Object.assign(gainNode,{gain:ramp});
  const controller=new LocalV2SpatialMonitorController(sink);
  await controller.start(plan);
  const order:string[]=[];
  const next={...fakeMonitor,connectHeadphones:vi.fn(()=>order.push('neu an')),dispose:vi.fn()};
  vi.mocked(LocalBinauralMonitor.create).mockImplementationOnce(async()=>{order.push('neu gebaut');return next as never;});
  fakeMonitor.dispose.mockImplementationOnce(()=>{order.push('alt weg');});
  dryInsert.mockClear();
  await controller.switchPlan(planClubSpeakers({widthM:8,depthM:8,satellites:16}));
  expect(order).toEqual(['neu gebaut','alt weg','neu an']);
  expect(dryInsert).not.toHaveBeenCalled();
  expect(controller.isActive).toBe(true);
  controller.stop();
  expect(next.dispose).toHaveBeenCalledTimes(1);
 });
 it('Stop während des Wechsels: nichts bleibt übrig, der trockene Weg kommt zurück',async()=>{
  Object.assign(gainNode,{gain:{value:1,setValueAtTime:vi.fn(),linearRampToValueAtTime:vi.fn()}});
  const controller=new LocalV2SpatialMonitorController(sink);
  await controller.start(plan);
  const next={...fakeMonitor,dispose:vi.fn()};
  vi.mocked(LocalBinauralMonitor.create).mockImplementationOnce(async()=>next as never);
  const pending=controller.switchPlan(planClubSpeakers({widthM:8,depthM:8,satellites:16}));
  controller.stop();
  await expect(pending).rejects.toThrow('superseded');
  expect(next.dispose).toHaveBeenCalledTimes(1);
  expect(controller.isActive).toBe(false);
  expect(dryInsert).toHaveBeenLastCalledWith(null);
 });
});
