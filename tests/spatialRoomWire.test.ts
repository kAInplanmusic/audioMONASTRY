import {describe,it,expect} from 'vitest';
import {V2MonitorGraph} from '../src/core/audio/V2MonitorGraph';
import {V2PreStereoSpatialBus} from '../src/core/spatial/v2/v2PreStereoSpatialBus';
import {roomMonitorPlan,SOLO_GAIN_CAP} from '../src/core/spatial/v2/roomMonitorPlan';
import {DEFAULT_ROOM_SETUP,normalizeRoomSetup,setSpeakerMuted,setSpeakerSolo,editSpeaker,type SpatialRoomSetup} from '../src/core/spatial/v2/roomSetup';
import {resolveRoomOutputRouting,routeBlockToDevice} from '../src/core/spatial/v2/outputAdapter';
import {adjacentPan2D} from '../src/core/spatial/v2/clubPlanner';

const ctx={sampleRate:48000,bufferSize:128,quantum:128/48000,currentTime:0};
const room=(p:Partial<SpatialRoomSetup>)=>normalizeRoomSetup({...DEFAULT_ROOM_SETUP,...p});
function render(bus:V2PreStereoSpatialBus,studio:V2MonitorGraph){studio.render(ctx);return bus.renderFromProcessedGraph(studio,128);}

describe('spatial room wiring: one plan for bus, meter, visualizer',()=>{
  it('follows room size/count/corrections/anchors/subs',()=>{
    for(const n of [12,16,24,32] as const){
      const p=roomMonitorPlan(room({widthM:4,depthM:12,satellites:n,subs:2}))!;
      expect(p.plan.satellites).toHaveLength(n);
      expect(p.plan.subwoofers).toHaveLength(2);
      expect(p.plan.room).toEqual({widthM:4,depthM:12});
      expect(p.plan.satellites.map(s=>s.outputChannel)).toEqual([...Array(n).keys()]);
    }
    const base=room({satellites:16});
    const id=roomMonitorPlan(base)!.speakerIds[3];
    const edited=roomMonitorPlan(editSpeaker(base,id,{x:1.5,y:-4}))!;
    expect(edited.plan.satellites.find(s=>s.id===id)!.positionM).toEqual({x:1.5,y:-4});
    expect(edited.key).not.toBe(roomMonitorPlan(base)!.key);
    const anchored=roomMonitorPlan(room({anchors:{enabled:true,left:{x:-1,y:3},right:{x:1,y:3}}}))!;
    expect(anchored.speakerIds).toContain('L');
  });
  it('swaps plan via message with preallocated buffers; refuses other channel count',()=>{
    const a=roomMonitorPlan(room({satellites:16}))!;
    const b=roomMonitorPlan(room({satellites:16,widthM:4,depthM:12}))!;
    const bus=new V2PreStereoSpatialBus(a.plan);
    const studio=new V2MonitorGraph(48000,128);
    studio.setSourceBuffer('channel1',[new Float32Array(128).fill(0.2)]);
    bus.setTrackPosition('channel1',{x:2,y:5});
    const first=render(bus,studio);
    bus.setPlan(b.plan);
    const second=render(bus,studio);
    expect(second).toBe(first); // same preallocated arrays
    expect(second[0]).toBe(first[0]);
    const pan=adjacentPan2D(b.plan,{x:2,y:5});
    const third=render(bus,studio);
    expect(third[pan.first][127]).toBeCloseTo(0.2*pan.gainFirst,5);
    expect(()=>bus.setPlan(roomMonitorPlan(room({satellites:24}))!.plan)).toThrow();
  });
});

describe('mute/solo producer',()=>{
  it('session mute → status + ramped bus gain; meter flag',()=>{
    const r=room({satellites:12});
    const p0=roomMonitorPlan(r)!;
    const id=p0.speakerIds[0];
    const p=roomMonitorPlan(setSpeakerMuted(r,id,true))!;
    expect(p.channelGains[0]).toBe(0);
    expect(p.muted[0]).toBe(true);
    const bus=new V2PreStereoSpatialBus(p.plan);
    const studio=new V2MonitorGraph(48000,128);
    studio.setSourceBuffer('channel1',[new Float32Array(128).fill(0.5)]);
    const s=p.plan.satellites[0].positionM;
    bus.setTrackPosition('channel1',{x:s.x,y:s.y});
    render(bus,studio);
    bus.setChannelGains(p.channelGains,48000);
    const out=render(bus,studio);
    // Rampe: nicht sofort 0, fällt monoton
    expect(out[0][0]).toBeGreaterThan(0);
    expect(out[0][127]).toBeLessThan(out[0][0]);
    for(let i=0;i<5;i++)render(bus,studio);
    expect(Math.max(...render(bus,studio)[0].map(Math.abs))).toBe(0);
    expect(setSpeakerMuted(setSpeakerMuted(r,id,true),id,false).muted).toEqual({});
  });
  it('solo caps level at SOLO_GAIN_CAP and mutes the rest; never > 1',()=>{
    const r=room({satellites:16});
    const id=roomMonitorPlan(r)!.speakerIds[5];
    const p=roomMonitorPlan(setSpeakerSolo(r,id))!;
    expect(p.channelGains[5]).toBeCloseTo(SOLO_GAIN_CAP,6);
    expect(SOLO_GAIN_CAP).toBeLessThan(1);
    expect(p.channelGains.filter(g=>g>0)).toHaveLength(1);
    const bus=new V2PreStereoSpatialBus(p.plan);
    bus.setChannelGains([5,5,5],48000);
    expect(bus.channelGain(0)).toBe(1);
    const studio=new V2MonitorGraph(48000,128);
    studio.setSourceBuffer('channel1',[new Float32Array(128).fill(0.5)]);
    render(bus,studio);
    expect(bus.channelGain(0)).toBe(1);
  });
  it('demo solo limits the source level',()=>{
    const p=roomMonitorPlan(room({satellites:16}))!;
    const bus=new V2PreStereoSpatialBus(p.plan);
    const studio=new V2MonitorGraph(48000,128);
    studio.setSourceBuffer('channel1',[new Float32Array(128).fill(0.5)]);
    const s=p.plan.satellites[0].positionM;
    bus.setTrackPosition('channel1',{x:s.x,y:s.y});
    const ref=render(bus,studio)[0][127];
    bus.setDemoMotion('channel1',{kind:'solo',sourceId:'channel1',soloSpeakerId:p.speakerIds[0],periodSec:8,startedAtMs:0} as never,null,0,48000);
    render(bus,studio);
    expect(render(bus,studio)[0][127]).toBeCloseTo(ref*SOLO_GAIN_CAP,5);
  });
});

describe('deviceMap → output router',()=>{
  it('identity without mapping, flags unassigned/conflicts once mapped',()=>{
    const r=room({satellites:12});
    const p=roomMonitorPlan(r)!;
    expect(resolveRoomOutputRouting(p,32)).toMatchObject({mode:'identity',unassigned:[]});
    const [a,b,c]=p.speakerIds;
    const m=roomMonitorPlan(room({satellites:12,deviceMap:{[a]:5,[b]:5,[c]:7}}))!;
    expect(m.unassigned.filter(Boolean)).toHaveLength(9);
    const routing=resolveRoomOutputRouting(m,32);
    expect(routing.mode).toBe('device-map');
    expect(routing.unassigned).toHaveLength(9);
    expect(routing.invalid.sort()).toEqual([a,b].sort());
    const block=p.speakerIds.map((_,i)=>new Float32Array(4).fill(i+1));
    const dev=routeBlockToDevice(block,routing,32);
    expect(dev[7][0]).toBe(m.channelOf[c]+1);
    expect(dev[5][0]).toBe(0);
  });
});
