/** SP-P1-02: exakter 2D-VBAP, wählbares Panning-Gesetz, Bewertung (TODO 5.1/5.6). */
import {describe,it,expect} from 'vitest';
import {V2MonitorGraph} from '../src/core/audio/V2MonitorGraph';
import {V2PreStereoSpatialBus} from '../src/core/spatial/v2/v2PreStereoSpatialBus';
import {planClubSpeakers,type ClubPlan} from '../src/core/spatial/v2/clubPlanner';
import {assignSpatialOutputChannels} from '../src/core/spatial/v2/channelMapping';
import {Vbap2dTable,type PanPairOut} from '../src/core/spatial/v2/vbap2d';
import {PlanPanner,normalizePanLaw,DEFAULT_SPATIAL_PAN_LAW} from '../src/core/spatial/v2/panLaw';
import {roomMonitorPlan} from '../src/core/spatial/v2/roomMonitorPlan';
import {DEFAULT_ROOM_SETUP,normalizeRoomSetup,setRoomPanLaw,editSpeaker} from '../src/core/spatial/v2/roomSetup';
import {evaluatePanLaw,audienceGrid} from '../src/core/spatial/v2/panQuality';
import {startDemo} from '../src/core/spatial/v2/demoMotion';

const SR=48000,Q=128;
const out=():PanPairOut=>({first:0,second:0,gainFirst:0,gainSecond:0});
/** Echter Raumplan mit korrigierter (verschobener) Position: unregelmäßiger Ring. */
function correctedPlan(law:'equal-power'|'vbap2d'='vbap2d'):ClubPlan{
  let room=setRoomPanLaw({...DEFAULT_ROOM_SETUP},law);
  room=editSpeaker(room,'front-1',{x:-2.5,y:3.6});
  const p=roomMonitorPlan(room);
  if(!p)throw new Error('kein Plan');
  return p.plan;
}
const gainsAt=(pan:PlanPanner,n:number,x:number,y:number)=>{
  const p=out();pan.panInto(x,y,p);
  const g=new Float64Array(n);g[p.first]+=p.gainFirst;if(p.second!==p.first)g[p.second]+=p.gainSecond;
  return {g,p};
};

describe('2D-VBAP auf echten Satellitenpositionen',()=>{
  it('360°-Sweep: Energiekonstanz, höchstens zwei benachbarte Kanäle, keine NaN, Wrap stetig',()=>{
    for(const plan of [correctedPlan(),
      planClubSpeakers({widthM:12,depthM:4,satellites:24,listenerM:{x:1.5,y:-0.8}}),
      planClubSpeakers({widthM:8,depthM:8,satellites:32})]){
      const n=plan.satellites.length;
      const pan=new PlanPanner(plan,'vbap2d');
      let prev:Float64Array|null=null,first:Float64Array|null=null,maxJump=0;
      for(let k=0;k<=3600;k++){
        const a=(k%3600)/10*Math.PI/180;
        const {g,p}=gainsAt(pan,n,plan.listenerM.x+3*Math.sin(a),plan.listenerM.y+3*Math.cos(a));
        expect(g.every(v=>Number.isFinite(v)&&v>=0&&v<=1)).toBe(true);
        expect(g.reduce((s,v)=>s+v*v,0)).toBeCloseTo(1,9);
        expect(p.second===p.first||p.second===(p.first+1)%n).toBe(true);
        if(prev)maxJump=Math.max(maxJump,...g.map((v,i)=>Math.abs(v-(prev as Float64Array)[i])));
        if(k===0)first=g;
        prev=g;
      }
      // 0,1°-Schritte: keine Sprünge, auch über 359,9°→0° (k=3600 = 0°).
      expect(maxJump).toBeLessThan(0.1);
      expect(Array.from(prev as Float64Array)).toEqual(Array.from(first as Float64Array));
    }
  });

  it('Paarwahl über den Winkel relativ zum Hörplatz; Velocity-Vektor zeigt exakt zur Quelle',()=>{
    const plan=planClubSpeakers({widthM:12,depthM:4,satellites:16,listenerM:{x:-2,y:1}});
    const pan=new PlanPanner(plan,'vbap2d');
    const L=plan.listenerM,s=plan.satellites;
    for(let i=0;i<s.length;i++){
      const a=s[i].positionM,b=s[(i+1)%s.length].positionM;
      const mx=(a.x+b.x)/2,my=(a.y+b.y)/2;
      const p=out();pan.panInto(mx,my,p);
      expect([p.first,p.second]).toEqual([i,(i+1)%s.length]);
      const ua=[(a.x-L.x),(a.y-L.y)],ub=[(b.x-L.x),(b.y-L.y)];
      const na=Math.hypot(ua[0],ua[1]),nb=Math.hypot(ub[0],ub[1]);
      const vx=p.gainFirst*ua[0]/na+p.gainSecond*ub[0]/nb,vy=p.gainFirst*ua[1]/na+p.gainSecond*ub[1]/nb;
      const err=Math.atan2(vx*(my-L.y)-vy*(mx-L.x),vx*(mx-L.x)+vy*(my-L.y));
      expect(Math.abs(err)).toBeLessThan(1e-9);
    }
  });

  it('Quelle exakt auf einem Lautsprecher → genau dieser Kanal mit 1, Rest exakt 0',()=>{
    const plan=correctedPlan();
    const pan=new PlanPanner(plan,'vbap2d');
    plan.satellites.forEach((sp,i)=>{
      const {g}=gainsAt(pan,plan.satellites.length,sp.positionM.x,sp.positionM.y);
      expect(g[i]).toBe(1);
      expect(g.filter((v,j)=>j!==i&&v!==0)).toHaveLength(0);
    });
  });

  it('Grenzfälle ohne NaN: Zentrum, kollinear, Lücke ≥ 180°, ein/kein Lautsprecher, ungültige Eingabe',()=>{
    const plan=correctedPlan();
    const pan=new PlanPanner(plan,'vbap2d');
    const c=out();pan.panInto(plan.listenerM.x,plan.listenerM.y,c);
    const ref=out();new PlanPanner(plan,'equal-power').panInto(plan.listenerM.x,plan.listenerM.y,ref);
    expect([c.first,c.second]).toEqual([ref.first,ref.second]); // beide: 0° vorne
    expect(c.gainFirst**2+c.gainSecond**2).toBeCloseTo(1,12);
    const nan=out();pan.panInto(NaN,Infinity,nan);
    expect(Number.isFinite(nan.gainFirst)&&Number.isFinite(nan.gainSecond)).toBe(true);
    // Kollinear: zwei Lautsprecher auf gleichem Azimut (1 m und 2 m vorne).
    const col=new Vbap2dTable({x:0,y:0},[{x:0,y:1},{x:0,y:2},{x:1,y:-1},{x:-1,y:-1}]);
    for(let d=0;d<360;d+=7){
      const p=out();col.panInto(Math.sin(d*Math.PI/180),Math.cos(d*Math.PI/180),p);
      expect(p.gainFirst**2+p.gainSecond**2).toBeCloseTo(1,12);
      expect(Number.isFinite(p.gainFirst)&&Number.isFinite(p.gainSecond)).toBe(true);
    }
    // Lücke ≥ 180°: Equal-Power innerhalb des Paars, stetig.
    const wide=new Vbap2dTable({x:0,y:0},[{x:0,y:1},{x:1,y:-0.1}]);
    const w=out();wide.panInto(-1,-0.5,w);
    expect(w.gainFirst**2+w.gainSecond**2).toBeCloseTo(1,12);
    const one=out();new Vbap2dTable({x:0,y:0},[{x:3,y:0}]).panInto(-1,0,one);
    expect([one.first,one.gainFirst,one.gainSecond]).toEqual([0,1,0]);
    const none=out();new Vbap2dTable({x:0,y:0},[{x:0,y:0}]).panInto(1,1,none);
    expect([none.first,none.gainFirst]).toEqual([-1,0]);
  });

  it('Kanal-ID: VBAP auf Lautsprecher X landet auf dem Busskanal channelOf[X]',()=>{
    let room=setRoomPanLaw({...DEFAULT_ROOM_SETUP},'vbap2d');
    room=editSpeaker(room,'right-2',{x:4,y:0.7});
    const rp=roomMonitorPlan(room)!;
    const bus=new V2PreStereoSpatialBus(rp.plan);
    const studio=new V2MonitorGraph(SR,Q);
    const target=rp.plan.satellites.find(s=>s.id==='right-2')!;
    bus.setTrackPosition('channel1',target.positionM);
    studio.setSourceBuffer('channel1',[new Float32Array(Q).fill(0.4)]);
    studio.render({sampleRate:SR,bufferSize:Q,quantum:Q/SR,currentTime:0});
    const pcm=bus.renderFromProcessedGraph(studio,Q);
    expect(bus.panLaw).toBe('vbap2d');
    const live=pcm.map((c,i)=>c.some(v=>v!==0)?i:-1).filter(i=>i>=0);
    expect(live).toEqual([rp.channelOf['right-2']]);
  });
});

describe('Panning-Gesetz: Session-Feld, Plan, klickfreie Umschaltung',()=>{
  it('alte Raumstände ohne panLaw bleiben gültig (Default), Feld überlebt die Normalisierung',()=>{
    const legacy=JSON.parse(JSON.stringify(DEFAULT_ROOM_SETUP));delete legacy.panLaw;
    expect(normalizeRoomSetup(legacy).panLaw).toBe(DEFAULT_SPATIAL_PAN_LAW);
    expect(normalizeRoomSetup({...legacy,panLaw:'vbap2d'}).panLaw).toBe('vbap2d');
    expect(normalizePanLaw('quatsch')).toBe(DEFAULT_SPATIAL_PAN_LAW);
    const a=roomMonitorPlan(setRoomPanLaw({...DEFAULT_ROOM_SETUP},'vbap2d'))!;
    const b=roomMonitorPlan(setRoomPanLaw({...DEFAULT_ROOM_SETUP},'equal-power'))!;
    expect(a.plan.panLaw).toBe('vbap2d');
    expect(a.key).not.toBe(b.key); // Planwechsel wird per Nachricht getauscht
    expect(a.count).toBe(b.count);
  });

  const run=(useDemo:boolean)=>{
    const ep=assignSpatialOutputChannels(correctedPlan('equal-power'));
    const vb=assignSpatialOutputChannels(correctedPlan('vbap2d'));
    const studio=new V2MonitorGraph(SR,Q);
    const bus=new V2PreStereoSpatialBus(ep);
    // Position, an der beide Gesetze deutlich verschieden aufteilen.
    const s=ep.satellites;
    const pos={x:0.7*s[2].positionM.x+0.3*s[3].positionM.x,y:0.7*s[2].positionM.y+0.3*s[3].positionM.y};
    bus.setTrackPosition('channel1',pos);
    if(useDemo)bus.setDemoMotion('channel1',startDemo('circle','channel1',0,{periodSec:8,radius:0.8}),{widthM:8,depthM:8},0,SR);
    let f=0;
    const flat:number[][]=s.map(()=>[]);
    const block=()=>{
      studio.setSourceBuffer('channel1',[new Float32Array(Q).fill(0.5)]);
      studio.render({sampleRate:SR,bufferSize:Q,quantum:Q/SR,currentTime:f/SR});f+=Q;
      bus.renderFromProcessedGraph(studio,Q).forEach((c,i)=>flat[i].push(...c));
    };
    for(let i=0;i<6;i++)block();
    const before=flat.map(c=>c[c.length-1]);
    bus.setPlan(vb);
    expect(bus.panLaw).toBe('vbap2d');
    for(let i=0;i<4;i++)block();
    bus.setPlan(ep);
    for(let i=0;i<4;i++)block();
    let maxStep=0;
    for(const c of flat)for(let i=Q*5;i<c.length;i++)maxStep=Math.max(maxStep,Math.abs(c[i]-c[i-1]));
    return {maxStep,before,after:flat.map(c=>c[Q*9])};
  };
  it('statische Quelle: Wechsel blendet innerhalb eines Blocks (kein Sprung)',()=>{
    const {maxStep,before,after}=run(false);
    const change=Math.max(...before.map((v,i)=>Math.abs(v-after[i])));
    expect(change).toBeGreaterThan(0.01); // Gesetz wirkt wirklich
    expect(maxStep).toBeLessThan(change/16);
  });
  it('Demo-Bahn: Wechsel blendet vom letzten Gewichtsvektor über',()=>{
    const {maxStep}=run(true);
    expect(maxStep).toBeLessThan(0.01);
  });
});

describe('Panning-Qualität (Simulation, 8×8 m, 16 Satelliten)',()=>{
  it('liefert endliche Kennzahlen; DBAP hat außermittig den kleinsten Energievektor',()=>{
    const plan=roomMonitorPlan({...DEFAULT_ROOM_SETUP})!.plan;
    const pos=audienceGrid(plan,0.5);
    expect(pos).toHaveLength(8);
    const r=Object.fromEntries((['equal-power','vbap2d','dbap'] as const).map(l=>[l,evaluatePanLaw(plan,l,pos)]));
    for(const v of Object.values(r)){
      expect(Number.isFinite(v.offCenterMeanErrorDeg)&&Number.isFinite(v.offCenterMeanRe)).toBe(true);
      expect(v.center.meanErrorDeg).toBeLessThan(5);
    }
    expect(r.dbap.offCenterMeanRe).toBeLessThan(r['vbap2d'].offCenterMeanRe);
    expect(r.dbap.offCenterMeanRe).toBeLessThan(r['equal-power'].offCenterMeanRe);
  });
});
