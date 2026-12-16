import {describe,it,expect,vi} from 'vitest';
import {VirtualBinauralMonitorProcessor} from '../src/audio/worklets/virtualBinauralMonitorProcessor';
import {roomMonitorPlan} from '../src/core/spatial/v2/roomMonitorPlan';
import {DEFAULT_ROOM_SETUP,type SpatialRoomSetup} from '../src/core/spatial/v2/roomSetup';
import {resolveRoomOutputRouting} from '../src/core/spatial/v2/outputAdapter';
import {createSpatialMeterRing,PostRouterMeterReader} from '../src/core/spatial/v2/postRouterMeter';
import {createVirtualSpatialOutputRing,VirtualSpatialOutputReader,VirtualSpatialOutputWriter,
  virtualOutputRouting,virtualSpatialOutputLabel,VSO_BLOCK,type VirtualSpatialOutputBlock} from '../src/core/spatial/v2/virtualSpatialOutput';

const SR=48000;
const room=(patch:Partial<SpatialRoomSetup>={}):SpatialRoomSetup=>({...DEFAULT_ROOM_SETUP,...patch});
/** Kanal-ID-Ton: Kanal c trägt konstant (c+1)/100. */
const idBlock=(n:number)=>Array.from({length:n},(_,c)=>new Float32Array(VSO_BLOCK).fill((c+1)/100));

function setup(r:SpatialRoomSetup){
  const p=roomMonitorPlan(r)!;
  const ring=createVirtualSpatialOutputRing(p.count,p.plan.subwoofers.length,SR,true);
  const w=new VirtualSpatialOutputWriter(ring);
  const routing=resolveRoomOutputRouting({speakerIds:p.speakerIds,deviceChannels:p.deviceChannels},p.count);
  w.setRouting(virtualOutputRouting(routing,p.count));
  w.setChannelGates(p.channelGains);
  w.reset();
  return {p,ring,w,reader:new VirtualSpatialOutputReader(ring)};
}
const settle=(w:VirtualSpatialOutputWriter,n:number)=>{for(let k=0;k<8;k++)w.process(idBlock(n),(k+1)*VSO_BLOCK);};

describe('VirtualSpatialOutput',()=>{
  it.each([12,16,24,32])('liefert volle %i-Kanal-Frames plus Subs, Kanal-ID am erwarteten Satelliten',(n)=>{
    const {p,w,reader}=setup(room({satellites:n as 12,subs:2}));
    expect(p.plan.subwoofers.length).toBe(2);
    expect(w.deviceChannels).toBe(n+2);
    settle(w,n);
    const got:VirtualSpatialOutputBlock[]=[];
    reader.drain((b)=>got.push({...b,channels:b.channels.map((c)=>c.slice())}));
    expect(got.length).toBe(8);
    const last=got[got.length-1];
    expect(last.channels.length).toBe(w.deviceChannels);
    // Mit Subs: Satelliten-Gerätekanäle LR4-hochpassgefiltert (Kanal-ID im Vollband-`logical`).
    for(let c=0;c<n;c++)expect(w.logical[c][64]).toBeCloseTo((c+1)/100,6);
    for(const ch of last.channels)expect(ch.every(Number.isFinite)).toBe(true);
    expect(last.channels[n][127]).toBeGreaterThan(0);
    expect(last.channels[n+1][127]).toBeGreaterThan(0);
    // Zwei getrennte Subs (eigene Satellitenhälfte), nicht kopiert.
    expect(Array.from(last.channels[n+1])).not.toEqual(Array.from(last.channels[n]));
  });
  it('deviceMap legt Busskanäle auf Gerätekanäle; nicht zugeordnete bleiben stumm',()=>{
    const base=roomMonitorPlan(room())!;
    const [a,b]=base.speakerIds;
    const {w,reader,p}=setup(room({deviceMap:{[a]:5,[b]:0}}));
    settle(w,p.count);
    let last:Float32Array[]=[];
    reader.drain((blk)=>{last=blk.channels.map((c)=>c.slice());});
    expect(last[5][10]).toBeCloseTo(1/100,6);
    expect(last[0][10]).toBeCloseTo(2/100,6);
    for(let d=0;d<p.count;d++)if(d!==0&&d!==5)expect(last[d].every((x)=>x===0)).toBe(true);
    expect(w.logical[2].every((x)=>x===0)).toBe(true);
  });
  it('Mute und Solo wirken auf die Frames (mit Rampe, danach exakt)',()=>{
    const base=roomMonitorPlan(room())!;
    const muteId=base.speakerIds[3],soloId=base.speakerIds[7];
    const m=setup(room({muted:{[muteId]:true}}));
    settle(m.w,m.p.count);
    expect(m.w.device[3].every((x)=>x===0)).toBe(true);
    expect(m.w.device[4][0]).toBeCloseTo(5/100,6);
    const s=setup(room({soloId}));
    settle(s.w,s.p.count);
    for(let c=0;c<s.p.count;c++)
      if(c===7)expect(s.w.device[c][0]).toBeCloseTo(8/100,6);else expect(s.w.device[c].every((x)=>x===0)).toBe(true);
    // Umschalten zur Laufzeit rampt (kein Sprung im ersten Sample).
    s.w.setChannelGates(new Array(s.p.count).fill(1));
    s.w.process(idBlock(s.p.count),0);
    expect(s.w.device[0][0]).toBeGreaterThan(0);
    expect(s.w.device[0][0]).toBeLessThan(1/100);
  });
  it('keine NaN: nicht-endliche Eingänge werden zu 0',()=>{
    const {w,p}=setup(room());
    const blk=idBlock(p.count);blk[0].fill(NaN);blk[1][3]=Infinity;
    w.process(blk,128);
    for(const ch of w.device)expect(ch.every(Number.isFinite)).toBe(true);
  });
  it('Nachrichten-Fallback ohne SharedArrayBuffer liefert dieselben Frames',()=>{
    const p=roomMonitorPlan(room())!;
    const ring=createVirtualSpatialOutputRing(p.count,p.plan.subwoofers.length,SR,false);
    const w=new VirtualSpatialOutputWriter(ring);
    const reader=new VirtualSpatialOutputReader(ring);
    for(let k=0;k<3;k++)w.process(idBlock(p.count),k*128);
    const got:number[]=[];
    reader.ingest(w.exportSince(reader.position),(b)=>got.push(b.channels[2][0]));
    expect(got.length).toBe(3);
    got.forEach((v)=>expect(v).toBeCloseTo(3/100,6));
    expect(reader.ingest(w.exportSince(reader.position),()=>{})).toBe(0);
  });
  it('überholter Leser zählt verworfene Blöcke statt halbe zu liefern',()=>{
    const {w,reader,ring,p}=setup(room());
    for(let k=0;k<ring.slots*2;k++)w.process(idBlock(p.count),k*128);
    const n=reader.drain(()=>{});
    expect(n).toBe(ring.slots-1);
    expect(reader.droppedBlocks).toBe(ring.slots+1);
  });
  it('Label ist ehrlich virtuell',()=>{
    expect(virtualSpatialOutputLabel(16,2)).toMatch(/virtuell.*kein Hardwareausgang/);
  });
});

describe('VirtualSpatialOutput im Monitor-Worklet',()=>{
  function worklet(n:number){
    (globalThis as any).sampleRate=SR;
    const p=new VirtualBinauralMonitorProcessor();
    const posted:any[]=[];p.port.postMessage=vi.fn((m:any)=>{posted.push(m);});
    const plan=roomMonitorPlan(room({satellites:n as 12}))!;
    p.port.onmessage?.({data:{type:'configure',plan:plan.plan}} as MessageEvent);
    return {p,plan,posted};
  }
  it('Stereo-Monitor bleibt bitgleich mit und ohne virtuellen Ausgang; Meter misst die Frames',()=>{
    const prior=(globalThis as any).sampleRate;
    try{
      const a=worklet(16),b=worklet(16);
      const ring=createVirtualSpatialOutputRing(16,a.plan.plan.subwoofers.length,SR,true);
      b.p.port.onmessage?.({data:{type:'vso-ring',ring}} as MessageEvent);
      expect(b.posted.some((m)=>m.type==='vso-ready')).toBe(true);
      const mute=a.plan.speakerIds[0];
      b.p.port.onmessage?.({data:{type:'vso-status',channelMap:a.plan.deviceChannels.map((_,i)=>i),
        gains:roomMonitorPlan(room({satellites:16,muted:{[mute]:true}}))!.channelGains}} as MessageEvent);
      b.p.port.onmessage?.({data:{type:'reset'}} as MessageEvent);
      a.p.port.onmessage?.({data:{type:'reset'}} as MessageEvent);
      const meter=createSpatialMeterRing(16,SR,true);
      b.p.port.onmessage?.({data:{type:'meter-ring',ring:meter}} as MessageEvent);
      b.p.port.onmessage?.({data:{type:'meter-enabled',enabled:true}} as MessageEvent);
      const reader=new VirtualSpatialOutputReader(ring);
      for(let k=0;k<20;k++){
        const inputs=idBlock(16).map((c)=>[c]);
        const oa=[[new Float32Array(128),new Float32Array(128)]],ob=[[new Float32Array(128),new Float32Array(128)]];
        a.p.process(inputs,oa);b.p.process(inputs,ob);
        expect(Array.from(ob[0][0])).toEqual(Array.from(oa[0][0]));
        expect(Array.from(ob[0][1])).toEqual(Array.from(oa[0][1]));
      }
      let last:Float32Array[]=[];
      expect(reader.drain((blk)=>{last=blk.channels.map((c)=>c.slice());})).toBe(20);
      expect(last[0].every((x)=>x===0)).toBe(true);
      expect(last[1][0]).toBeCloseTo(2/100,6);
      const snap=new PostRouterMeterReader(meter).read();
      expect(snap).not.toBeNull();
      expect(snap!.channels[0].peak).toBe(0);
      expect(snap!.channels[1].peak).toBeCloseTo(2/100,6);
    }finally{(globalThis as any).sampleRate=prior;}
  });
  it('100× Start/Stop/Neuaufbau (Satellitenzahl-Wechsel) ohne Wachstum',()=>{
    const prior=(globalThis as any).sampleRate;
    try{
      const counts=[12,16,24,32] as const;
      const {p}=worklet(12);
      let lastPosted=0;
      const out=[[new Float32Array(128),new Float32Array(128)]];
      for(let k=0;k<100;k++){
        const n=counts[k%4];
        const plan=roomMonitorPlan(room({satellites:n,subs:(k%3) as 0}))!;
        p.port.onmessage?.({data:{type:'configure',plan:plan.plan}} as MessageEvent);
        const ring=createVirtualSpatialOutputRing(n,plan.plan.subwoofers.length,SR,true);
        p.port.onmessage?.({data:{type:'vso-ring',ring}} as MessageEvent);
        p.port.onmessage?.({data:{type:'vso-ring',ring}} as MessageEvent); // idempotent
        p.process(idBlock(n).map((c)=>[c]),out);
        expect(Atomics.load(new Int32Array(ring.control),0)).toBe(1);
        p.port.onmessage?.({data:{type:'vso-ring',ring:null}} as MessageEvent);
        p.port.onmessage?.({data:{type:'vso-ring',ring:null}} as MessageEvent);
        p.process(idBlock(n).map((c)=>[c]),out);
        expect(Atomics.load(new Int32Array(ring.control),0)).toBe(1); // gestoppt: schreibt nicht mehr
        expect((p as any).vso).toBeNull();
        lastPosted++;
      }
      expect(lastPosted).toBe(100);
      // Falsche Kanalzahl wird abgewiesen, kein halber Zustand.
      const bad=createVirtualSpatialOutputRing(16,0,SR,true);
      p.port.onmessage?.({data:{type:'vso-ring',ring:bad}} as MessageEvent);
      expect((p as any).vso).toBeNull();
    }finally{(globalThis as any).sampleRate=prior;}
  });
});
