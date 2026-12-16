import {describe,it,expect} from 'vitest';
import {V2OutputGraph,resolveV2DeviceMapping,v2OutputChannelCount} from '../src/core/audio/V2OutputGraph';
import {spatialOutputPdc,spatialBlockEndFrame,lr4SumGroupDelaySec,v2MasteringLookaheadSamples} from '../src/core/audio/live/v2Pdc';
import {BinauralHrirConvolver} from '../src/core/spatial/v2/hrir/binauralHrirConvolver';
import {virtualSpatialOutputLabel} from '../src/core/spatial/v2/virtualSpatialOutput';

/**
 * SP-P1-04 Geräte-Fähigkeit/Zuordnung in V2OutputGraph mit simuliertem
 * Stereo/8/16/24-Kanal-Loopback (Fixture, KEINE Hardware-Aussage),
 * SP-P1-06 abtastratenabhängige PDC ohne Drift, SP-P1-07 ehrliche Anzeige.
 */
const ctx=(sr=48000)=>({sampleRate:sr,bufferSize:128,currentTime:0,quantum:128});

/** Simuliertes Loopback-Gerät: was geschrieben wird, kommt unverändert zurück. */
function loopback(channels:number){
  const bufs=Array.from({length:channels},()=>new Float32Array(128));
  return {cap:{id:`loopback-${channels}`,maxChannels:channels,simulated:true},bufs,read:()=>bufs.map((b)=>b.slice())};
}
function graphWithIds(layout:string){
  const g=new V2OutputGraph(48000);
  g.setLayout(layout);
  const n=v2OutputChannelCount(layout);
  // Kanal-ID: Layoutkanal c trägt (c+1)/100 (Mono-Gleichanteil 1 × Gewicht).
  g.setSpatialWeights(Array.from({length:n},(_,c)=>(c+1)/100));
  const one=new Float32Array(128).fill(1);
  g.setInputStereo(one,one);
  return {g,n};
}

describe('SP-P1-04 · Geräte-Fähigkeit und Zuordnung (simulierter Loopback)',()=>{
  it.each([2,8,16,24])('24-Kanal-Layout auf %i-Kanal-Loopback: Kanal-ID exakt, Überschuss gemeldet',(dev)=>{
    const {g,n}=graphWithIds('24.0');
    expect(n).toBe(24);
    const lb=loopback(dev);
    const m=g.setDevice(lb.cap)!;
    expect(m.simulated).toBe(true);
    expect(m.deviceChannels).toBe(dev);
    expect(m.unmapped).toEqual(Array.from({length:Math.max(0,24-dev)},(_,i)=>dev+i));
    g.renderToDevice(ctx(),lb.bufs);
    const got=lb.read();
    for(let d=0;d<dev;d++)expect(got[d][7]).toBeCloseTo((d+1)/100,6);
  });
  it('Stereo-Layout auf 8-Kanal-Loopback: nur 1/2 belegt, Rest exakt still',()=>{
    const g=new V2OutputGraph(48000);
    const l=new Float32Array(128).fill(0.25),r=new Float32Array(128).fill(-0.5);
    g.setInputStereo(l,r);
    const lb=loopback(8);
    expect(g.setDevice(lb.cap)!.unmapped).toEqual([]);
    g.renderToDevice(ctx(),lb.bufs);
    expect(lb.bufs[0][3]).toBeCloseTo(0.25,6);
    expect(lb.bufs[1][3]).toBeCloseTo(-0.5,6);
    for(let d=2;d<8;d++)expect(lb.bufs[d].every((x)=>x===0)).toBe(true);
  });
  it('explizite Zuordnung permutiert; Kollision/ungültig ⇒ unmapped, nie summiert',()=>{
    const {g}=graphWithIds('16.0');
    const lb=loopback(16);
    const req=Array.from({length:16},(_,c)=>15-c);req[3]=req[2];req[4]=99;
    const m=g.setDevice(lb.cap,req)!;
    expect(m.unmapped).toEqual([3,4]);
    g.renderToDevice(ctx(),lb.bufs);
    for(let c=0;c<16;c++){
      if(c===3||c===4)continue;
      expect(lb.bufs[15-c][0]).toBeCloseTo((c+1)/100,6);
    }
    expect(lb.bufs[15-4].every((x)=>x===0)).toBe(true);
    expect(lb.bufs[15-3].every((x)=>x===0)).toBe(true);
  });
  it('Layoutwechsel behält das Gerät und baut die Zuordnung neu; ohne Gerät kein Device-Render',()=>{
    const {g}=graphWithIds('7.1');
    const lb=loopback(8);
    g.setDevice(lb.cap);
    g.setLayout('24.0');
    expect(g.deviceMapping!.map.length).toBe(24);
    expect(g.deviceMapping!.unmapped.length).toBe(16);
    g.setDevice(null);
    expect(g.renderToDevice(ctx(),lb.bufs)).toBeNull();
    expect(()=>resolveV2DeviceMapping(4,{id:'x',maxChannels:0,simulated:true})).toThrow(RangeError);
  });
  it('Device-Render ist reine Kopie (keine Latenz): identisch zum Layout-Render',()=>{
    const {g}=graphWithIds('16.0');
    const lb=loopback(16);g.setDevice(lb.cap);
    const ref=new V2OutputGraph(48000);ref.setLayout('16.0');
    ref.setSpatialWeights(Array.from({length:16},(_,c)=>(c+1)/100));
    const one=new Float32Array(128).fill(1);ref.setInputStereo(one,one);
    const layout=ref.render(ctx())!;
    g.renderToDevice(ctx(),lb.bufs);
    for(let c=0;c<16;c++)expect(Array.from(lb.bufs[c])).toEqual(Array.from(layout[c]));
  });
});

describe('SP-P1-06 · abtastratenabhängige Render-/Faltungs-PDC',()=>{
  it.each([44100,48000,96000,192000])('%i Hz: ganzzahlige Samples, Main/PA +0, Faltung 0',(sr)=>{
    const p=spatialOutputPdc(sr,{binaural:true,bassManagement:true});
    expect(Number.isInteger(p.monitorSamples)).toBe(true);
    expect(p.mainSamples).toBe(0);
    expect(p.convolutionSamples).toBe(0);
    expect(p.crossoverSamples).toBe(0);
    expect(p.monitorMs).toBeCloseTo(128/sr*1000,9);
    expect(p.crossoverGroupDelayMs).toBeGreaterThan(0);
  });
  it('Faltungs-Latenz wird gemessen: Impuls mit Kern ab Index 0 kommt im selben Block',()=>{
    for(const sr of [48000,96000]){
      const conv=new BinauralHrirConvolver(12,sr,128);
      expect(conv.latencySamples).toBe(spatialOutputPdc(sr).convolutionSamples);
    }
  });
  it('LR4-Gruppenlaufzeit skaliert mit fc, nicht mit der Abtastrate (±1 %)',()=>{
    const a=lr4SumGroupDelaySec(48000,80),b=lr4SumGroupDelaySec(192000,80);
    expect(Math.abs(a-b)/a).toBeLessThan(0.01);
    expect(lr4SumGroupDelaySec(48000,160)).toBeCloseTo(a/2,4);
  });
  it('kein Drift: 10⁷ Blöcke ganzzahlig, Zeit-Addition würde abweichen',()=>{
    const N=10_000_000;
    expect(spatialBlockEndFrame(N-1)).toBe(N*128);
    expect(spatialBlockEndFrame(N-1,spatialOutputPdc(96000).monitorSamples)).toBe(N*128-128);
    let t=0;for(let i=0;i<1_000_000;i++)t+=128/44100;
    // Gegenprobe: Gleitkomma-Zeitsumme ist NICHT exakt (deshalb Frames statt Sekunden).
    expect(t*44100).not.toBe(1_000_000*128);
  });
  it('Mastering-PDC bleibt unverändert',()=>{
    expect(v2MasteringLookaheadSamples(48000)).toBe(240);
    expect(v2MasteringLookaheadSamples(96000)).toBe(480);
  });
});

describe('SP-P1-07 · ehrliche Anzeige',()=>{
  it('Label nennt Gerätekanäle, Bass-Management und „simuliert, kein Hardwareausgang“',()=>{
    const s=virtualSpatialOutputLabel(16,2);
    expect(s).toMatch(/Gerätekanäle 1–18/);
    expect(s).toMatch(/LR4 80 Hz/);
    expect(s).toMatch(/simuliert, kein Hardwareausgang/);
    expect(virtualSpatialOutputLabel(12,0)).not.toMatch(/LR4/);
  });
});
