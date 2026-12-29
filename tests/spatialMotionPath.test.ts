import {describe,expect,it} from 'vitest';
import {normalizeMotionPath,pathPositionInto,type MotionPath} from '../src/core/spatial/v2/motionPath';
import {demoPositionAt,fillDemoMotionBlock,normalizeDemoMotion,startDemo,withRecordedPath} from '../src/core/spatial/v2/demoMotion';
const positionAt=(p:MotionPath,t:number,loop=false)=>{const out={x:0,y:0};pathPositionInto(p,t,loop,out);return out;};
describe('spatial recorded motion paths',()=>{
  const raw={version:1,duration:2,points:[{time:0,x:-1,y:0},{time:2,x:1,y:0}]};
  it('interpolates deterministically and clamps end points',()=>{
    const p=normalizeMotionPath(raw)!;
    expect(positionAt(p,1)).toEqual({x:0,y:0});
    expect(positionAt(p,10)).toEqual({x:1,y:0});
    expect(positionAt(p,2.5,true)).toEqual({x:-0.5,y:0});
  });
  it('rejects duplicate timestamps, invalid numbers and unbounded recordings',()=>{
    expect(normalizeMotionPath({...raw,points:[raw.points[0],raw.points[0]]})).toBeNull();
    expect(normalizeMotionPath({...raw,points:[{time:0,x:Infinity,y:0}]})).toBeNull();
    expect(normalizeMotionPath({...raw,duration:3601})).toBeNull();
  });
  it('clamps imported XY to safe room coordinates',()=>{
    expect(normalizeMotionPath({...raw,points:[{time:0,x:5,y:-5}]} )?.points[0]).toEqual({time:0,x:1,y:-1});
  });
  it('Schleife läuft ohne Sprung vom letzten zum ersten Punkt',()=>{
    const p=normalizeMotionPath(raw)!;
    let worst=0,last=positionAt(p,1.9,true).x;
    for(let i=1;i<=0.2*48000;i++){const x=positionAt(p,1.9+i/48000,true).x;worst=Math.max(worst,Math.abs(x-last));last=x;}
    expect(worst).toBeLessThan(0.002);
    expect(positionAt(p,1.99,false).x).toBeCloseTo(0.99);
  });
  it('als Session-Bahn: Aufnahme wird erst beim Abspielen verbunden, Audio und Anzeige sind gleich',()=>{
    const room={widthM:10,depthM:6};
    const saved=startDemo('path','channel1',0);
    expect(saved).not.toHaveProperty('path');
    expect(demoPositionAt(saved,room,1)).toBeNull();
    const motion=withRecordedPath(saved,{channel1:raw});
    expect(normalizeDemoMotion(JSON.parse(JSON.stringify(motion)))).toEqual(motion);
    expect(demoPositionAt(motion,room,0.5)).toEqual({x:-2.5,y:0});
    const x=new Float32Array(128),y=new Float32Array(128);
    expect(fillDemoMotionBlock(motion,room,0.5,48000,x,y)).toBe(true);
    expect(x[127]).toBeCloseTo(demoPositionAt(motion,room,0.5+127/48000)!.x,5);
    // Fremde oder kaputte Aufnahmen bewegen nichts.
    expect(withRecordedPath(saved,{channel2:raw})).toBe(saved);
    expect(withRecordedPath(saved,{channel1:{points:'x'}})).toBe(saved);
  });
});
