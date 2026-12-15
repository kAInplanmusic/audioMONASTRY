/**
 * spatialMONK · Kanalidentität am echten Post-Routing-PCM (TODO 5.1).
 * Kette: V2MonitorGraph (echter Kanalzug) → V2PreStereoSpatialBus (Kanalzuordnung)
 * → SpatialPcmTransport (SAB) → Monitor-Worklet → PostRouterMeter-Ring → Leser.
 */
import {describe,it,expect} from 'vitest';
import {V2MonitorGraph} from '../src/core/audio/V2MonitorGraph';
import {V2PreStereoSpatialBus} from '../src/core/spatial/v2/v2PreStereoSpatialBus';
import {planClubSpeakers,type ClubPlan} from '../src/core/spatial/v2/clubPlanner';
import {assignSpatialOutputChannels} from '../src/core/spatial/v2/channelMapping';
import {createSpatialPcmShared,SpatialPcmTransport} from '../src/core/spatial/v2/spatialPcmTransport';
import {VirtualBinauralMonitorProcessor} from '../src/audio/worklets/virtualBinauralMonitorProcessor';
import {createSpatialMeterRing,PostRouterMeterReader,type PostRouterSnapshot} from '../src/core/spatial/v2/postRouterMeter';
import {SpatialMeterBridge} from '../src/core/spatial/v2/meterBridge';
import {mapVirtualMeters} from '../src/core/spatial/v2/virtualInterface';

const SR=48000,Q=128;
type Count=12|16|24|32;
const COUNTS:Count[]=[12,16,24,32];

function rig(n:Count){
  const plan:ClubPlan=assignSpatialOutputChannels(planClubSpeakers({widthM:8,depthM:8,satellites:n}));
  const studio=new V2MonitorGraph(SR,Q);
  const bus=new V2PreStereoSpatialBus(plan);
  const shared=createSpatialPcmShared(n,SR);
  const producer=new SpatialPcmTransport(shared);
  const worklet=new VirtualBinauralMonitorProcessor();
  worklet.port.postMessage=()=>{};
  worklet.port.onmessage?.({data:{type:'configure',plan}} as MessageEvent);
  worklet.port.onmessage?.({data:{type:'spatial-pcm-transport',shared}} as MessageEvent);
  const ring=createSpatialMeterRing(n,SR,false);
  const reader=new PostRouterMeterReader(ring);
  worklet.port.onmessage?.({data:{type:'meter-ring',ring}} as MessageEvent);
  worklet.port.onmessage?.({data:{type:'meter-enabled',enabled:true}} as MessageEvent);
  let frame=0;
  const out=[[new Float32Array(Q),new Float32Array(Q)]];
  const empty:Float32Array[][]=[];
  /** Ein Block; liefert das echte Post-Routing-PCM dieses Blocks (Kopie). */
  const block=(src:Float32Array|null,track:'channel1'|'channel2'='channel1')=>{
    studio.setSourceBuffer(track,[src??new Float32Array(Q)]);
    studio.render({sampleRate:SR,bufferSize:Q,quantum:Q/SR,currentTime:frame/SR});
    const pcm=bus.renderFromProcessedGraph(studio,Q);
    producer.publish(pcm);
    (globalThis as {currentFrame?:number}).currentFrame=frame;
    worklet.process(empty,out);
    frame+=Q;
    return pcm.map(c=>Float32Array.from(c));
  };
  /** Läuft bis zum nächsten Ring-Schnappschuss. */
  const untilSnapshot=(src:Float32Array|null):PostRouterSnapshot=>{
    for(let i=0;i<64;i++){block(src);const s=reader.read(frame);if(s)return s;}
    throw new Error('no snapshot');
  };
  return {plan,studio,bus,block,untilSnapshot,reader,worklet,get frame(){return frame;}};
}
const dc=(v:number)=>new Float32Array(Q).fill(v);
const energy=(x:Float32Array)=>x.reduce((a,v)=>a+v*v,0);
const satPos=(plan:ClubPlan,k:number)=>plan.satellites[k].positionM;

describe.each(COUNTS)('Kanalidentität %i Satelliten am Post-Routing-PCM',(n)=>{
  it('Kanal 1..N einzeln: nur der Zielkanal trägt Signal, Meter-LED nur dort (N×N-Identität)',()=>{
    const r=rig(n);
    const matrix:number[][]=[];
    for(let k=0;k<n;k++){
      r.bus.setTrackPosition('channel1',satPos(r.plan,k));
      r.untilSnapshot(dc(0.25)); // Rampen-Intervall verwerfen
      const snap=r.untilSnapshot(dc(0.25));
      const target=r.plan.satellites[k].outputChannel as number;
      matrix.push(snap.channels.map(c=>c.rms>1e-6?1:0));
      expect(snap.channels.filter(c=>c.active).map(c=>c.channel)).toEqual([target]);
    }
    // Permutationsmatrix (jeder Satellit genau ein Ausgang, jeder Ausgang genau einmal).
    for(let i=0;i<n;i++){
      expect(matrix[i].reduce((a,b)=>a+b,0)).toBe(1);
      expect(matrix.reduce((a,row)=>a+row[i],0)).toBe(1);
    }
  });
  it('vorn/hinten: vorne liegende Quelle trifft vordere Satelliten, hinten hintere',()=>{
    const r=rig(n);
    for(const [y,sign] of [[3.5,1],[-3.5,-1]] as const){
      r.bus.setTrackPosition('channel1',{x:0,y});
      r.block(dc(0.2));
      const pcm=r.block(dc(0.2));
      const active=pcm.map((c,i)=>({i,e:energy(c)})).filter(x=>x.e>1e-9);
      expect(active.length).toBeGreaterThan(0);
      for(const a of active){
        const sat=r.plan.satellites.find(s=>s.outputChannel===a.i)!;
        expect(Math.sign(sat.positionM.y)).toBe(sign);
      }
    }
  });
  it('alles stumm: keine LED, kein Clip; Stumm-Status kommt an',()=>{
    const r=rig(n);
    r.worklet.port.onmessage?.({data:{type:'meter-channel-status',muted:Array(n).fill(true),unassigned:[]}} as MessageEvent);
    const snap=r.untilSnapshot(null);
    expect(snap.channels.every(c=>!c.active&&!c.clipped&&c.muted&&c.peak===0)).toBe(true);
  });
  it('Polarität: negativer Impuls bleibt negativ auf dem Zielkanal',()=>{
    const r=rig(n);
    const k=Math.floor(n/3),target=r.plan.satellites[k].outputChannel as number;
    r.bus.setTrackPosition('channel1',satPos(r.plan,k));
    r.block(null);
    const x=new Float32Array(Q);x[10]=-0.5;x[20]=0.5;
    const pcm=r.block(x);
    expect(pcm[target][10]).toBeLessThan(0);
    expect(pcm[target][20]).toBeGreaterThan(0);
    expect(Math.abs(pcm[target][10])).toBeCloseTo(Math.abs(pcm[target][20]),6);
  });
  it('Panning-Energie: konstante Leistung zwischen zwei Nachbarn',()=>{
    const r=rig(n);
    r.bus.setTrackPosition('channel1',satPos(r.plan,0));
    r.block(dc(0.2));
    const solo=r.block(dc(0.2)).reduce((a,c)=>a+energy(c),0);
    const a=satPos(r.plan,0),b=satPos(r.plan,1);
    r.bus.setTrackPosition('channel1',{x:(a.x+b.x)/2,y:(a.y+b.y)/2});
    r.block(dc(0.2));
    const pcm=r.block(dc(0.2));
    const used=pcm.filter(c=>energy(c)>1e-9).length;
    expect(used).toBe(2);
    expect(pcm.reduce((s,c)=>s+energy(c),0)/solo).toBeCloseTo(1,4);
  });
  it('verzögerter Impuls: Position im Block bleibt erhalten (keine Bus-Latenz)',()=>{
    const r=rig(n);
    const k=n-1,target=r.plan.satellites[k].outputChannel as number;
    r.bus.setTrackPosition('channel1',satPos(r.plan,k));
    r.block(null);
    const x=new Float32Array(Q);x[77]=0.4;
    const pcm=r.block(x);
    let arg=0;for(let i=0;i<Q;i++)if(Math.abs(pcm[target][i])>Math.abs(pcm[target][arg]))arg=i;
    expect(arg).toBe(77);
    // Rest nur aus gerundetem Azimut (≤ −120 dB), weit unter der LED-Schwelle.
    for(let c=0;c<n;c++)if(c!==target)expect(energy(pcm[c])).toBeLessThan(1e-12);
  });
  it('Clipping: nur der übersteuerte Kanal meldet Clip',()=>{
    const r=rig(n);
    const k=1,target=r.plan.satellites[k].outputChannel as number;
    r.bus.setTrackPosition('channel1',satPos(r.plan,k));
    r.block(dc(1.5));
    const snap=r.untilSnapshot(dc(1.5));
    const clipped=snap.channels.filter(c=>c.clipped).map(c=>c.channel);
    expect(clipped).toEqual([target]);
  });
  it('Anzeige ohne falsche LEDs; Aktualisierungsverzug gemessen',()=>{
    const r=rig(n);
    const k=2,target=r.plan.satellites[k].outputChannel as number;
    r.bus.setTrackPosition('channel1',satPos(r.plan,k));
    r.block(dc(0.3));
    const bridge=new SpatialMeterBridge();
    bridge.configure(n,SR);
    // Leser pollt im 40-ms-Takt (25 Hz) auf der Audio-Uhr; gemessen wird Alter des Schnappschusses.
    const pollFrames=Math.round(SR*0.04);
    let nextPoll=r.frame+pollFrames;
    const ages:number[]=[];
    for(let i=0;i<200;i++){
      r.block(dc(0.3));
      if(r.frame>=nextPoll){
        nextPoll+=pollFrames;
        const s=r.reader.read(r.frame);
        if(s){ages.push(s.latencyMs!);bridge.ingestSnapshot(s);}
      }
    }
    expect(ages.length).toBeGreaterThan(5);
    // Verzug ist gemessen und begrenzt durch Poll-Takt + ein Quantum.
    expect(Math.max(...ages)).toBeLessThanOrEqual(40+Q/SR*1000+1e-6);
    const frame=bridge.snapshot()!;
    expect(frame.source).toBe('post-router');
    const views=mapVirtualMeters(frame,r.plan.satellites);
    expect(views.filter(v=>v.active).map(v=>v.channel)).toEqual([target]);
  });
});

describe('Meter-Status getrennt / nicht zugeordnet / Underrun',()=>{
  it('fehlender Transport-Block zählt als Underrun; getrennte Eingänge ohne LED',()=>{
    const plan=assignSpatialOutputChannels(planClubSpeakers({widthM:8,depthM:8,satellites:12}));
    const w=new VirtualBinauralMonitorProcessor();w.port.postMessage=()=>{};
    w.port.onmessage?.({data:{type:'configure',plan}} as MessageEvent);
    const ring=createSpatialMeterRing(12,SR,false),reader=new PostRouterMeterReader(ring);
    w.port.onmessage?.({data:{type:'meter-ring',ring}} as MessageEvent);
    w.port.onmessage?.({data:{type:'meter-enabled',enabled:true}} as MessageEvent);
    w.port.onmessage?.({data:{type:'meter-channel-status',muted:[],unassigned:[false,true]}} as MessageEvent);
    const out=[[new Float32Array(Q),new Float32Array(Q)]];
    const inputs=Array.from({length:12},(_,i)=>i===0||i===1?[dc(0.5)]:[]);
    let snap=null;for(let i=0;i<20&&!snap;i++){w.process(inputs,out);snap=reader.read();}
    expect(snap!.channels[0].active).toBe(true);
    expect(snap!.channels[1].unassigned).toBe(true);
    expect(snap!.channels[1].active).toBe(false);
    expect(snap!.channels[5].disconnected).toBe(true);
    expect(snap!.channels[5].active).toBe(false);
    // Transport ohne Produzent: jeder Block ist ein Underrun.
    const shared=createSpatialPcmShared(12,SR);
    w.port.onmessage?.({data:{type:'spatial-pcm-transport',shared}} as MessageEvent);
    snap=null;for(let i=0;i<20&&!snap;i++){w.process([],out);snap=reader.read();}
    expect(snap!.underruns).toBe(ring.intervalFrames/Q);
    expect(snap!.channels.some(c=>c.active)).toBe(false);
  });
});
