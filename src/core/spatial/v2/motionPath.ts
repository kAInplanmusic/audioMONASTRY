/** Deterministic, serializable spatial automation (seconds, normalized XY). */
export interface MotionPoint { time: number; x: number; y: number }
export interface MotionPath { version: 1; duration: number; points: MotionPoint[] }
const clamp=(n:number)=>Math.max(-1,Math.min(1,n));
export function normalizeMotionPath(value:unknown):MotionPath|null {
  if(!value||typeof value!=='object')return null;
  const v=value as Partial<MotionPath>;
  if(v.version!==1||!Array.isArray(v.points)||v.points.length<1||v.points.length>36000)return null;
  if(typeof v.duration!=='number'||!Number.isFinite(v.duration)||v.duration<0||v.duration>3600)return null;
  let previous=-1;
  const points:MotionPoint[]=[];
  for(const p of v.points){
    if(!p||typeof p.time!=='number'||!Number.isFinite(p.time)||p.time<0||p.time>v.duration||
      p.time<=previous||typeof p.x!=='number'||!Number.isFinite(p.x)||
      typeof p.y!=='number'||!Number.isFinite(p.y))return null;
    points.push({time:p.time,x:clamp(p.x),y:clamp(p.y)});
    previous=p.time;
  }
  return {version:1,duration:v.duration,points};
}
/** Schleifenende: so lange läuft die Quelle vom letzten zum ersten Punkt (kein Sprung). */
const LOOP_CLOSE_S=0.05;
/** Punkt der Aufnahme zur Zeit `seconds`; schreibt in `out`, keine Allokation (auch für den Audio-Thread). */
export function pathPositionInto(path:MotionPath,seconds:number,loop:boolean,out:{x:number;y:number}):void{
  const points=path.points,d=path.duration;
  if(points.length===0){out.x=0;out.y=0;return;}
  if(!Number.isFinite(seconds))seconds=0;
  const t=loop&&d>0?((seconds%d)+d)%d:Math.max(0,Math.min(seconds,d));
  segmentInto(points,t,out);
  if(!loop||d<=0)return;
  const close=Math.min(LOOP_CLOSE_S,d/4),left=d-t;
  if(left<close){
    const f=1-left/close;
    out.x+=(points[0].x-out.x)*f;out.y+=(points[0].y-out.y)*f;
  }
}
function segmentInto(points:readonly MotionPoint[],t:number,out:{x:number;y:number}):void{
  let low=0,high=points.length-1;
  while(low<high){const mid=(low+high+1)>>1;if(points[mid].time<=t)low=mid;else high=mid-1;}
  const a=points[low],b=points[Math.min(low+1,points.length-1)];
  const f=a===b||t<=a.time?0:Math.min(1,(t-a.time)/(b.time-a.time));
  out.x=a.x+(b.x-a.x)*f;out.y=a.y+(b.y-a.y)*f;
}
