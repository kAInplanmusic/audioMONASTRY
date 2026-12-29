import type {VirtualFrame} from '../../core/spatial/v2/virtualInterface';
import {mapVirtualMeters} from '../../core/spatial/v2/virtualInterface';
import type {SpatialVec2} from '../../core/spatial/v2/model';
import {roomMonitorPlan} from '../../core/spatial/v2/roomMonitorPlan';
import {routingIssueIds, type RoomLayout, type SpatialRoomSetup} from '../../core/spatial/v2/roomSetup';
import {storageGetJson,storageSetJson} from '../../utils/storage';
import {SpatialMeterHistoryPanel} from './SpatialMeterHistoryPanel';
import React,{useEffect,useMemo,useRef,useState} from 'react';

export interface VisualizerSource {id:string;name:string;positionM:SpatialVec2;moving:boolean}

/** Fensterlage ist eine persönliche Vorliebe (`PERSONAL_KEYS`), nicht Teil der Session. */
const WINDOW_KEY='audiomonastry_spatial_window';
/** Auf den sichtbaren Bereich begrenzt: ein kleinerer Bildschirm darf das Fenster nicht verlieren. */
function visible(p:{x:number;y:number}){
  const at=(v:number,size:number)=>Math.max(0,Math.min(v,Math.max(0,size-80)));
  return {x:at(p.x,window.innerWidth),y:at(p.y,window.innerHeight)};
}
function savedPosition(){
  const p=storageGetJson<{x?:unknown;y?:unknown}>(WINDOW_KEY);
  const at=(v:unknown,fallback:number)=>typeof v==='number'&&Number.isFinite(v)?v:fallback;
  // Schmaler Bildschirm: das Fenster nutzt die ganze Breite und beginnt links.
  return visible({x:window.innerWidth<480?0:at(p?.x,20),y:at(p?.y,80)});
}
const ARROWS:Record<string,[number,number]>={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};

/**
 * Render-only Fenster. Zeigt die KORRIGIERTEN Lautsprecherpositionen aus dem
 * Raumplan (Anker, Korrekturen, Subs), IDs, Hörer und Quellbewegung im echten
 * Seitenverhältnis. Live-Meter kommen ausschließlich aus geroutetem PCM.
 */
export function SpatialLiveVisualizer({room,layout,frame,sources=[],onClose}:{
  room:Pick<SpatialRoomSetup,'widthM'|'depthM'>&Partial<SpatialRoomSetup>;layout:RoomLayout;frame:VirtualFrame|null;
  sources?:readonly VisualizerSource[];onClose:()=>void
}){
  const [position,setPositionState]=useState(savedPosition);
  const positionRef=useRef(position);
  const setPosition=(p:{x:number;y:number})=>{positionRef.current=p;setPositionState(p);};
  const [collapsed,setCollapsed]=useState(false);
  const drag=useRef<{x:number;y:number;startX:number;startY:number}|null>(null);
  const geometry=useMemo(()=>{
    const scale=Math.min(300/room.widthM,300/room.depthM);
    return {w:room.widthM*scale,h:room.depthM*scale,scale};
  },[room.widthM,room.depthM]);
  const sats=useMemo(()=>layout.speakers.filter(s=>s.role==='satellite'),[layout.speakers]);
  const subs=useMemo(()=>layout.speakers.filter(s=>s.role==='subwoofer'),[layout.speakers]);
  const issues=useMemo(()=>routingIssueIds(layout),[layout]);
  const fullRoom=room.version!==undefined?room as SpatialRoomSetup:null;
  const meters=useMemo(()=>{
    if(!frame||frame.channels.length!==sats.length)return null;
    // Busskanal aus demselben Raumplan wie Monitor/Bus (nicht deviceMap, nicht Listenindex).
    const mp=fullRoom?roomMonitorPlan(fullRoom):null;
    if(!mp)return null;
    try {
      return mapVirtualMeters(frame,sats.map(s=>({id:s.id,positionM:s.positionM,outputChannel:mp.channelOf[s.id]??null})));
    }catch{return null;}
  },[frame,sats,fullRoom]);
  useEffect(()=>{
    const move=(e:PointerEvent)=>{
      const d=drag.current;if(!d)return;
      setPosition(visible({x:d.startX+e.clientX-d.x,y:d.startY+e.clientY-d.y}));
    };
    const fit=()=>setPosition(visible(positionRef.current));
    const up=()=>{
      if(drag.current)storageSetJson(WINDOW_KEY,positionRef.current);
      drag.current=null;
    };
    window.addEventListener('pointermove',move);
    window.addEventListener('pointerup',up);
    window.addEventListener('resize',fit);
    return ()=>{window.removeEventListener('resize',fit);window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up);};
  },[]);
  const sx=(x:number)=>20+(x/room.widthM+0.5)*geometry.w;
  const sy=(y:number)=>20+(0.5-y/room.depthM)*geometry.h;
  const listener=layout.plan?.listenerM??{x:0,y:0};
  const moveByKey=(e:React.KeyboardEvent)=>{
    const step=ARROWS[e.key];
    if(!step)return;
    e.preventDefault();
    const by=e.shiftKey?50:10;
    setPosition(visible({x:positionRef.current.x+step[0]*by,y:positionRef.current.y+step[1]*by}));
    storageSetJson(WINDOW_KEY,positionRef.current);
  };
  return <aside role="dialog" aria-label="spatialMONK Live-Visualisierung"
    onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();onClose();}}} style={{
    position:'fixed',left:position.x,top:position.y,zIndex:10000,width:Math.max(270,geometry.w+40),boxSizing:'border-box',
    resize:'both',overflow:'auto',minWidth:260,maxWidth:'100vw',maxHeight:'85vh',
    border:'1px solid #64748b',borderRadius:10,background:'#101925',color:'#e2e8f0',
    boxShadow:'0 8px 30px #0009',padding:10
  }}>
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,
      cursor:'move',touchAction:'none'}} onPointerDown={e=>{
      if((e.target as HTMLElement).closest('button'))return;
      drag.current={x:e.clientX,y:e.clientY,startX:position.x,startY:position.y};
    }}>
      <strong>spatialMONK · LIVE</strong>
      <div style={{display:'flex',gap:4}}>
        <button type="button" className="am-tg" aria-label="Fenster mit den Pfeiltasten verschieben" title="Mit den Pfeiltasten verschieben"
          onKeyDown={moveByKey}>✥</button>
        <button type="button" className="am-tg" aria-expanded={!collapsed} aria-label={collapsed?'Aufklappen':'Einklappen'}
          onClick={()=>setCollapsed(x=>!x)}>{collapsed?'▢':'−'}</button>
        <button type="button" className="am-tg" aria-label="Visualisierung schließen" onClick={onClose}>×</button>
      </div>
    </div>
    {!collapsed&&<>
      <div role="status" style={{fontSize:11,margin:'8px 0',color:meters?'#86efac':'#fbbf24'}}>
        {meters?(frame?.source==='post-router'
          ?`POST-ROUTER-PCM · Verzug ${frame.latencyMs===null||frame.latencyMs===undefined?'–':Math.round(frame.latencyMs)+' ms'} · Underruns ${frame.underruns??0}`
          :'PCM-Meter · letzter empfangener Frame'):'WARTET AUF PCM · keine Live-Audiodaten verbunden'}
      </div>
      {layout.warnings.length>0&&<ul role="alert" style={{fontSize:11,color:'#f87171',margin:'0 0 6px',paddingLeft:16}}>
        {layout.warnings.map((w,i)=><li key={i}>{w.message}</li>)}
      </ul>}
      <svg role="img" aria-label={`Raum ${room.widthM} × ${room.depthM} Meter mit ${sats.length} Lautsprechern`}
        viewBox={`0 0 ${geometry.w+40} ${geometry.h+40}`}
        style={{width:'100%',maxHeight:420,display:'block'}}>
        <rect data-testid="vis-room" x={20} y={20} width={geometry.w} height={geometry.h} stroke="#94a3b8" fill="#162335"/>
        <text x={20+geometry.w/2} y={14} fontSize="9" fill="#cbd5e1" textAnchor="middle">FRONT</text>
        {sats.map((s,i)=>{
          const m=meters?.[i];const active=m?.active??false;const bad=issues.has(s.id);
          const dead=m?.disconnected||m?.unassigned;
          const fill=dead?'#1e293b':m?.clipped?'#f87171':active?'#4ade80':m?.muted?'#334155':s.kind==='anchor'?'#edaa56':s.kind==='locked'?'#a3e635':s.kind==='edited'?'#facc15':'#64748b';
          return <g key={s.id} data-testid={`vis-speaker-${s.id}`} data-kind={s.kind} data-invalid={bad?'true':'false'}
            data-led={active&&!dead?'on':'off'} data-clip={m?.clipped?'true':'false'}
            data-status={!m?'no-pcm':m.unassigned?'unassigned':m.disconnected?'disconnected':m.muted?'muted':'ok'}>
            <circle cx={sx(s.positionM.x)} cy={sy(s.positionM.y)} r={s.kind==='anchor'?7:active?7:4.5}
              fill={fill} stroke={bad?'#ef4444':dead?'#94a3b8':'none'} strokeDasharray={dead?'2 2':undefined} strokeWidth={2}/>
            <text x={sx(s.positionM.x)} y={sy(s.positionM.y)-8} fontSize="7" fill="#e2e8f0" textAnchor="middle">{s.id}</text>
            <title>{`${s.id} (${s.kind}) · X ${s.positionM.x.toFixed(2)} m Y ${s.positionM.y.toFixed(2)} m · Ausgang ${s.outputChannel===null?'–':s.outputChannel+1} · ${m?(m.unassigned?'NICHT ZUGEORDNET':m.disconnected?'GETRENNT':Math.round(20*Math.log10(Math.max(m.rms,1e-9)))+' dBFS'+(m.muted?' · STUMM':'')+(m.clipped?' · CLIP':'')):'kein PCM'}${bad?' · UNGÜLTIGES ROUTING':''}`}</title>
          </g>;
        })}
        {subs.map(s=>{const bad=issues.has(s.id);return <g key={s.id} data-testid={`vis-speaker-${s.id}`} data-kind="sub" data-invalid={bad?'true':'false'}>
          <rect x={sx(s.positionM.x)-6} y={sy(s.positionM.y)-6} width={12} height={12} fill="#e879f9" stroke={bad?'#ef4444':'none'} strokeWidth={2}/>
          <text x={sx(s.positionM.x)} y={sy(s.positionM.y)-9} fontSize="7" fill="#f5d0fe" textAnchor="middle">{s.id}</text>
        </g>;})}
        <g data-testid="vis-listener"><circle cx={sx(listener.x)} cy={sy(listener.y)} r="4" fill="#38bdf8"/>
          <title>Hörer</title></g>
        {sources.map(src=><g key={src.id} data-testid={`vis-source-${src.id}`} data-moving={src.moving?'true':'false'}>
          <rect x={sx(src.positionM.x)-4} y={sy(src.positionM.y)-4} width={8} height={8}
            fill={src.moving?'#fb7185':'#fb923c'} transform={`rotate(45 ${sx(src.positionM.x)} ${sy(src.positionM.y)})`}/>
          <title>{`${src.name}: X ${src.positionM.x.toFixed(2)} m / Y ${src.positionM.y.toFixed(2)} m${src.moving?' · Demo-Bewegung':''}`}</title>
        </g>)}
      </svg>
      <div style={{fontSize:11}}>SAT {sats.length} · SUB {subs.length}{layout.speakers.some(s=>s.kind==='anchor')?' · L/R-ANKER':''} · {issues.size?`${issues.size} UNGÜLTIG · `:''}SIMULATION, NICHT EINGEMESSEN</div>
      {fullRoom&&<SpatialMeterHistoryPanel room={fullRoom}/>}
    </>}
  </aside>;
}
