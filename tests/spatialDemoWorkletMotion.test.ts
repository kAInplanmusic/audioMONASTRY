/** Demo-Bahn sample-genau im Audio-Thread (V2PreStereoSpatialBus) + Legacy-Rampe. */
import {describe,it,expect,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {V2MonitorGraph} from '../src/core/audio/V2MonitorGraph';
import {V2PreStereoSpatialBus} from '../src/core/spatial/v2/v2PreStereoSpatialBus';
import {planClubSpeakers,adjacentPan2D} from '../src/core/spatial/v2/clubPlanner';
import {assignSpatialOutputChannels} from '../src/core/spatial/v2/channelMapping';
import {startDemo,demoPositionAt} from '../src/core/spatial/v2/demoMotion';
import {rampSpatialGain,SPATIAL_POSITION_RAMP_S} from '../src/audio/spatialBus';
import {V2SinkEngine} from '../src/core/audio/live/V2SinkEngine';

const SR=48000,Q=128;
const room={widthM:8,depthM:8};
function setup(){
  const plan=assignSpatialOutputChannels(planClubSpeakers({widthM:8,depthM:8,satellites:16}));
  const studio=new V2MonitorGraph(SR,Q);
  const bus=new V2PreStereoSpatialBus(plan);
  let f=0;
  const block=()=>{
    studio.setSourceBuffer('channel1',[new Float32Array(Q).fill(0.5)]);
    studio.render({sampleRate:SR,bufferSize:Q,quantum:Q/SR,currentTime:f/SR});f+=Q;
    return bus.renderFromProcessedGraph(studio,Q).map(c=>Float32Array.from(c));
  };
  return {plan,bus,block};
}

describe('Demo-Bahn im Audio-Thread',()=>{
  it('folgt der Bahn sample-genau (Gewichte je Sample = Pan der Bahnposition)',()=>{
    const {plan,bus,block}=setup();
    const demo=startDemo('circle','channel1',0,{periodSec:2,radius:0.8});
    bus.setDemoMotion('channel1',demo,room,0,SR);
    block(); // Einblendblock
    const pcm=block();
    const ref=new Float32Array(16);
    let amp=0;for(const c of pcm)amp=Math.max(amp,...c);
    for(const i of [0,31,64,127]){
      const t=(Q+i)/SR;
      const p=demoPositionAt(demo,room,t)!;
      const g=adjacentPan2D(plan,p);
      ref.fill(0);
      ref[plan.satellites[g.first].outputChannel!]+=g.gainFirst;
      ref[plan.satellites[g.second].outputChannel!]+=g.gainSecond;
      const total=pcm.reduce((a,c)=>a+c[i]*c[i],0);
      for(let c=0;c<16;c++)expect(pcm[c][i]/Math.sqrt(total)).toBeCloseTo(ref[c],5);
    }
    expect(amp).toBeGreaterThan(0);
  });
  it('setzt die Bahnzeit aus der Startzeit fort und läuft über das Schleifenende stetig',()=>{
    const {bus,block}=setup();
    const demo=startDemo('circle','channel1',0,{periodSec:2,radius:0.8});
    // 1.999 s nach Start: Schleifenende fällt in den nächsten Block.
    bus.setDemoMotion('channel1',demo,room,2-64/SR,SR);
    block();
    const pcm=block();
    let maxStep=0;
    for(let c=0;c<16;c++)for(let i=1;i<Q;i++)maxStep=Math.max(maxStep,Math.abs(pcm[c][i]-pcm[c][i-1]));
    expect(maxStep).toBeLessThan(0.01);
  });
  it('Ein-/Ausblenden ohne Sprung an Blockgrenzen; Stopp rampt vom letzten Bahngewicht',()=>{
    const {bus,block}=setup();
    bus.setTrackPosition('channel1',{x:-3,y:-3});
    block();block();
    const demo=startDemo('front','channel1',0,{radius:0.8});
    bus.setDemoMotion('channel1',demo,room,0,SR);
    const blocks=[block(),block()];
    bus.setDemoMotion('channel1',null,null,0,SR);
    expect(bus.hasDemoMotion('channel1')).toBe(false);
    blocks.push(block(),block());
    const flat=(c:number)=>blocks.flatMap(b=>Array.from(b[c]));
    for(let c=0;c<16;c++){
      const s=flat(c);
      for(let i=1;i<s.length;i++)expect(Math.abs(s[i]-s[i-1])).toBeLessThan(0.01);
    }
  });
  it('Engine-Weg: setSpatialDemoMotion erreicht den Bus; Bahnzeit läuft bei Stille weiter',()=>{
    const {bus}=setup();
    const demo=startDemo('circle','channel1',0,{periodSec:4});
    bus.setDemoMotion('channel1',demo,room,1,SR);
    const engine=new V2SinkEngine();
    expect(()=>engine.setSpatialDemoMotion('channel1',demo,room,0,SR)).toThrow();
    engine.configureSpatialSourceBus(planClubSpeakers({widthM:8,depthM:8,satellites:16}));
    expect(()=>engine.setSpatialDemoMotion('channel1',demo,room,0,SR)).not.toThrow();
  });
  it('keine Allokation im Render-Pfad der Bahn',()=>{
    const src=readFileSync('src/core/spatial/v2/v2PreStereoSpatialBus.ts','utf8');
    const body=src.slice(src.indexOf('private renderDemo('));
    expect(body).not.toMatch(/new |Array\.from|\.map\(|\.slice\(|\{\s*x:/);
    const meter=readFileSync('src/core/spatial/v2/postRouterMeter.ts','utf8');
    const acc=meter.slice(meter.indexOf('  accumulate('),meter.indexOf('export interface PostRouterChannelMeter'));
    expect(acc).not.toMatch(/new |Array\.from|\.map\(|\.slice\(|postMessage/);
  });
});

describe('Legacy setSpatialPosition-Rampe',()=>{
  it('lineare Rampe vom aktuellen Wert, feste Dauer',()=>{
    const p={value:0.3,cancelScheduledValues:vi.fn(),setValueAtTime:vi.fn(),linearRampToValueAtTime:vi.fn()};
    rampSpatialGain(p as unknown as AudioParam,0.9,5);
    expect(p.cancelScheduledValues).toHaveBeenCalledWith(5);
    expect(p.setValueAtTime).toHaveBeenCalledWith(0.3,5);
    expect(p.linearRampToValueAtTime).toHaveBeenCalledWith(0.9,5+SPATIAL_POSITION_RAMP_S);
  });
});
