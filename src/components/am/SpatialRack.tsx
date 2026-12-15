/**
 * spatialMONK · Objekte im Raum platzieren und bewegen
 * =====================================================
 * Vorlage: docs/design/audioMONASTRY-design.html + V2_UI_VERKABELUNG.md
 *
 * VERKABELUNG (korrigiert 2026-10-26): Diese Komponente ruft ausschließlich
 * Engine-Methoden auf, die es wirklich gibt —
 *   audioEngine.setSpatialPosition(track, x, y)   HRTF-Pan + N-Kanal-Gewichte
 *   audioEngine.setSpatialSetup(setupId)          Mehrkanal-Konfiguration
 *   audioEngine.setSpatialMode('ON_TOP'|'SEPARATION')
 * Vorher standen hier `setSpatialWidth` / `setSpatialObject`, die es NIE gab:
 * die Regler liefen per Optional-Chaining-Cast ins Leere (kein Klang).
 *
 * `sp.w` (Stereo-Breite) und `sp.K.z` (Distanz) haben im V2-Pfad keine
 * Entsprechung und sind deshalb entfernt statt als Attrappe stehen gelassen.
 * Der Pfad (`sp.spd`) ist echt: er bewegt die Quelle über setSpatialPosition.
 */
import React, { useEffect, useRef, useState } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { readPluginSettings, writePluginSettings, isPluginSettingsHolder, subscribeSpatialSettings } from '../../utils/pluginSettings';
import { AmCard, AmKnob, AmToggle, AmLed, AmXyPad, AmSeg, AmTabs, AM_MODULE } from './amUi';
import type { TrackType } from '../../types';
import { SpatialRoomEditor, ROOM_SECTION } from '../spatial/SpatialRoomEditor';
import {normalizeMotionPath,positionAt,type MotionPath,type MotionPoint} from '../../core/spatial/v2/motionPath';

/** Kanäle in Mixer-Reihenfolge 1–8 (Quellen, die über die Kanalzüge Ton senden). */
const CHANNELS: { id: TrackType; name: string }[] = [
  { id: 'channel1', name: 'Drops' },
  { id: 'channel2', name: 'Song' },
  { id: 'channel3', name: 'Drums' },
  { id: 'channel4', name: 'Synth' },
  { id: 'channel5', name: 'Instru' },
  { id: 'channel6', name: 'Vox' },
  { id: 'channel7', name: 'Sound' },
  { id: 'channel8', name: 'Stems' },
];

interface SpatialObject { x: number; y: number; on: boolean }

interface SpatialState {
  setup: string;
  mode: 'ON_TOP' | 'SEPARATION';
  pathOn: boolean;
  pathSpeed: number;
  objects: Record<string, SpatialObject>;
  recordedPaths?: Record<string, MotionPath>;
}

const DEFAULTS: SpatialState = {
  setup: '2.0',
  mode: 'ON_TOP',
  pathOn: false,
  pathSpeed: 0.5,
  recordedPaths: {},
  objects: CHANNELS.reduce((acc, c) => {
    acc[c.id] = { x: 0, y: 0, on: false };
    return acc;
  }, {} as Record<string, SpatialObject>),
};

function restore(): SpatialState {
  const raw = readPluginSettings<Partial<SpatialState>>('spatial');
  const objects = { ...DEFAULTS.objects };
  CHANNELS.forEach((c) => {
    const saved = raw?.objects?.[c.id];
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) && typeof saved.on === 'boolean')
      objects[c.id] = { x: Math.max(-1, Math.min(1, saved.x)), y: Math.max(-1, Math.min(1, saved.y)), on: saved.on };
  });
  const recordedPaths:Record<string,MotionPath>={};
  for(const c of CHANNELS){const p=normalizeMotionPath(raw?.recordedPaths?.[c.id]);if(p)recordedPaths[c.id]=p;}
  // Der Raumzustand (Abschnitt `room`) gehört dem Raum-Editor und wird beim Schreiben frisch gelesen.
  const { room: _room, ...rest } = (raw ?? {}) as Partial<SpatialState> & { room?: unknown };
  return { ...DEFAULTS, ...rest, objects, recordedPaths,
    setup: typeof raw?.setup==='string'?raw.setup:DEFAULTS.setup,
    mode: raw?.mode==='SEPARATION'?'SEPARATION':'ON_TOP',
    pathOn: raw?.pathOn===true,
    pathSpeed: typeof raw?.pathSpeed==='number'&&Number.isFinite(raw.pathSpeed)?Math.max(0,Math.min(1,raw.pathSpeed)):DEFAULTS.pathSpeed };
}

export const SpatialRack = React.memo(function SpatialRack() {
  const [state, setState] = useState<SpatialState>(restore);
  const [activeChannel, setActiveChannel] = useState<TrackType>('channel1');
  const [activeTab, setActiveTab] = useState<'objects' | 'layout' | 'paths'>('objects');
  const phaseRef = useRef(0);
  const lastFrameRef = useRef<number | null>(null);
  const recordingRef = useRef<{channel:TrackType;started:number;points:MotionPoint[]}|null>(null);
  const [recording,setRecording] = useState(false);
  const [playRecorded,setPlayRecorded] = useState(false);
  const [loopRecorded,setLoopRecorded] = useState(true);
  const [holder,setHolder] = useState(()=>isPluginSettingsHolder('spatial'));
  const sourceRef = useRef<SpatialObject>(state.objects[activeChannel]);
  sourceRef.current=state.objects[activeChannel];
  const color = AM_MODULE['spatial']?.color ?? '#4cc9f0';

  // Setups einmal aus der Engine lesen (echte Liste, keine eigene Kopie).
  const [setups] = useState(() => {
    try {
      return audioEngine.getSpatialSetups().map((s) => ({ id: s.id, label: s.label }));
    } catch {
      return [{ id: '2.0', label: '2.0 (Stereo)' }];
    }
  });

  // Anfangsstand in die Engine schreiben
  useEffect(() => {
    try {
      audioEngine.setSpatialSetup(state.setup);
      audioEngine.setSpatialMode(state.mode);
      CHANNELS.forEach((c) => {
        const o = state.objects[c.id];
        const x = o.on ? o.x : 0;
        const y = o.on ? o.y : 0;
        audioEngine.setSpatialPosition(c.id, x, y);
        audioEngine.v2LiveSink.setSpatialTrackPosition(c.id, {x:x*3.5,y:y*3.5});
      });
    } catch { /* Engine noch nicht bereit – Werte bleiben im Stand */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nur beim Einhängen
  }, []);

  useEffect(()=>{
    const unsubscribe=subscribeSpatialSettings(settings=>{
      if(isPluginSettingsHolder('spatial'))return;
      recordingRef.current=null;
      setRecording(false);
      setPlayRecorded(false);
      setState(previous=>{
        const raw=settings as Partial<SpatialState>|null;
        if(!raw)return previous;
        const objects={...DEFAULTS.objects};
        for(const c of CHANNELS){const o=raw.objects?.[c.id];if(o&&Number.isFinite(o.x)&&Number.isFinite(o.y)&&typeof o.on==='boolean')objects[c.id]={x:Math.max(-1,Math.min(1,o.x)),y:Math.max(-1,Math.min(1,o.y)),on:o.on};}
        const recordedPaths:Record<string,MotionPath>={};
        for(const c of CHANNELS){const p=normalizeMotionPath(raw.recordedPaths?.[c.id]);if(p)recordedPaths[c.id]=p;}
        return {...previous,objects,recordedPaths};
      });
    });
    const timer=window.setInterval(()=>{
      const owns=isPluginSettingsHolder('spatial');
      setHolder(owns);
      if(!owns&&recordingRef.current){recordingRef.current=null;setRecording(false);}
      if(!owns)setPlayRecorded(false);
    },250);
    return ()=>{unsubscribe();window.clearInterval(timer);};
  },[]);

  // Persistieren (Session-Stand, nur der Halter schreibt)
  useEffect(() => {
    const room = readPluginSettings('spatial', { section: ROOM_SECTION });
    writePluginSettings('spatial', room ? { ...state, [ROOM_SECTION]: room } : state);
  }, [state]);

  const activeSourceEnabled = state.objects[activeChannel]?.on;
  const activeRecordedPath = state.recordedPaths?.[activeChannel];

  // Spatial movement is time-based (not monitor-refresh-rate based). A stopped
  // or disabled source must never keep receiving motion updates.
  useEffect(() => {
    if ((!state.pathOn && !playRecorded) || !activeSourceEnabled || !holder || recording) {
      lastFrameRef.current = null;
      return;
    }
    let frame: number | null = null;
    const started = performance.now();
    const path = activeRecordedPath;
    if(playRecorded && !path){return;}
    const step = (now: number) => {
      const previous = lastFrameRef.current;
      lastFrameRef.current = now;
      // Clamp long background-tab gaps so returning to the tab does not jump.
      const dt = previous === null ? 0 : Math.max(0, Math.min(0.05, (now - previous) / 1000));
      if(!playRecorded)phaseRef.current += dt * 0.24 * (0.2 + state.pathSpeed * 1.8);
      const recorded = playRecorded && path ? positionAt(path,(now-started)/1000,loopRecorded) : null;
      const x = recorded?.x ?? Math.cos(phaseRef.current);
      const y = recorded?.y ?? Math.sin(phaseRef.current) * 0.7;
      try {
        audioEngine.setSpatialPosition(activeChannel, x, y);
        audioEngine.v2LiveSink.setSpatialTrackPosition(activeChannel, { x: x * 3.5, y: y * 3.5 });
      } catch { /* Engine may not be ready yet. */ }
      if(playRecorded && path && !loopRecorded && (now-started)/1000>=path.duration){
        setPlayRecorded(false);
        return;
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      lastFrameRef.current = null;
      // Restore the user's manual position after motion stops or changes track.
      try {
        const latest=sourceRef.current;
        const x = latest.on ? latest.x : 0;
        const y = latest.on ? latest.y : 0;
        audioEngine.setSpatialPosition(activeChannel, x, y);
        audioEngine.v2LiveSink.setSpatialTrackPosition(activeChannel, { x: x * 3.5, y: y * 3.5 });
      } catch { /* Engine may already be detached. */ }
    };
  }, [state.pathOn, state.pathSpeed, activeSourceEnabled, activeRecordedPath, playRecorded, loopRecorded, activeChannel, holder, recording]);

  const patchObject = (ch: TrackType, patch: Partial<SpatialObject>) => {
    if(!holder)return;
    const recording = recordingRef.current;
    if(recording?.channel===ch && (patch.x!==undefined||patch.y!==undefined)){
      const previous=state.objects[ch];
      const x=Math.max(-1,Math.min(1,patch.x??previous.x));
      const y=Math.max(-1,Math.min(1,patch.y??previous.y));
      const time=Math.max(0,(performance.now()-recording.started)/1000);
      if(time<=3600 && recording.points.length<36000 && time>(recording.points.at(-1)?.time??-1))recording.points.push({time,x,y});
    }
    const previous = state.objects[ch];
    const nextObject = { ...previous, ...patch };
    // Side effects must not run inside a React state updater (StrictMode may
    // replay updaters). A disabled source is kept at its neutral position.
    try {
      const x = nextObject.on ? nextObject.x : 0;
      const y = nextObject.on ? nextObject.y : 0;
      audioEngine.setSpatialPosition(ch, x, y);
      audioEngine.v2LiveSink.setSpatialTrackPosition(ch, { x: x * 3.5, y: y * 3.5 });
    } catch { /* Engine may not be ready yet. */ }
    setState(prev => ({ ...prev, objects: { ...prev.objects, [ch]: { ...prev.objects[ch], ...patch } } }));
  };

  const toggleRecording = () => {
    if(!holder)return;
    if(recordingRef.current){
      const recording=recordingRef.current;
      recordingRef.current=null;
      setRecording(false);
      const duration=Math.max(0,(performance.now()-recording.started)/1000);
      const path=normalizeMotionPath({version:1,duration:Math.min(duration,3600),points:recording.points});
      if(path)setState(prev=>({...prev,recordedPaths:{...prev.recordedPaths,[recording.channel]:path}}));
    }else{
      setPlayRecorded(false);
      setState(p=>({...p,pathOn:false}));
      const o=state.objects[activeChannel];
      recordingRef.current={channel:activeChannel,started:performance.now(),points:[{time:0,x:o.x,y:o.y}]};
      setRecording(true);
    }
  };

  useEffect(()=>()=>{recordingRef.current=null;},[]);

  const setSetup = (id: string) => {
    if(!holder)return;
    setState((p) => ({ ...p, setup: id }));
    try { audioEngine.setSpatialSetup(id); } catch { /* noop */ }
  };

  const setMode = (mode: 'ON_TOP' | 'SEPARATION') => {
    if(!holder)return;
    setState((p) => ({ ...p, mode }));
    try { audioEngine.setSpatialMode(mode); } catch { /* noop */ }
  };

  const chName = (id: TrackType) => CHANNELS.find((c) => c.id === id)?.name ?? id;
  const obj = state.objects[activeChannel];

  return (
    <div className="am-rackrow" data-testid="spatial-rack">
      {/* Raum-Konfiguration */}
      <AmCard title="Raum" style={{ width: 220 }}>
        <span className="am-lbl">Mehrkanal</span>
        <select
          className="am-sel"
          aria-label="Raum-Konfiguration"
          value={state.setup}
          onChange={(e) => setSetup(e.target.value)}
          disabled={!holder}
          style={{ width: '100%' }}
        >
          {setups.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        <div style={{ marginTop: 10 }}>
          <span className="am-lbl">Ausgabe</span>
          <AmSeg
            label="Spatial-Modus"
            value={state.mode}
            options={[['ON_TOP', 'ON TOP'], ['SEPARATION', 'SEPARATION']] as const}
            onChange={setMode}
          />
        </div>
        <p className="am-hint" style={{ marginTop: 8 }}>
          ON TOP: Stereo bleibt hörbar, Spatial-Bus läuft zusätzlich. SEPARATION: nur der Mehrkanal-Bus ist hörbar.
        </p>
        <div className="am-row am-c" style={{ marginTop: 10, gap: 8 }}>
          <AmToggle
            on={state.pathOn}
            onClick={() => {if(!holder||recording)return;setPlayRecorded(false);setState((p) => ({ ...p, pathOn: !p.pathOn }));}}
            kind="m"
            ariaLabel="Pfad-Bewegung ein/aus"
          >
            PFAD
          </AmToggle>
          <AmLed on={state.pathOn} color="ok" size="s" label="Pfad" />
        </div>
        {state.pathOn && (
          <AmKnob
            size="s"
            value={state.pathSpeed}
            min={0}
            max={1}
            def={0.5}
            unit="pct"
            label="Tempo"
            title="Geschwindigkeit der Kreisbewegung"
            onChange={(v) => {if(holder)setState((p) => ({ ...p, pathSpeed: v }));}}
          />
        )}
      </AmCard>

      {/* Objekt platzieren */}
      <AmCard title={`Objekt · ${chName(activeChannel)}`} style={{ flex: 1, minWidth: 420 }}>
        <AmTabs
          tabs={[
            { id: 'objects', label: 'Objekte' },
            { id: 'layout', label: 'Raum' },
            { id: 'paths', label: 'Pfade' },
          ]}
          active={activeTab}
          onChange={(id: string) => setActiveTab(id as 'objects' | 'layout' | 'paths')}
        />
        <div id={`panel-${activeTab}`} role="tabpanel" aria-labelledby={`tab-${activeTab}`}>
          {activeTab === 'objects' && (
            <>
              <div className="am-row am-c" style={{ gap: 4, marginTop: 12, flexWrap: 'wrap' }}>
                {CHANNELS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`am-tg ${activeChannel === c.id ? 'am-on' : ''}`}
                    onClick={() => {if(recording || playRecorded)return;setActiveChannel(c.id);}}
                    aria-pressed={activeChannel === c.id}
                    disabled={(recording || playRecorded) && activeChannel !== c.id}
                    aria-label={`Kanal ${c.name}`}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {c.name}
                      <AmLed on={state.objects[c.id].on} color={state.objects[c.id].on ? 'ok' : 'lock'} size="xs" />
                    </span>
                  </button>
                ))}
              </div>

              <div className="am-row am-c" style={{ gap: 16, marginTop: 12 }}>
                <div style={{ flex: 1, maxWidth: 320 }}>
                  <AmXyPad
                    x={obj.x}
                    y={obj.y}
                    onChange={(x, y) => patchObject(activeChannel, { x, y })}
                    label={`${chName(activeChannel)} Position`}
                    xLabel="Links/Rechts"
                    yLabel="Hinten/Vorne"
                    grid
                    quadrantLabels={{ tl: 'L·V', tr: 'R·V', bl: 'L·H', br: 'R·H' }}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                  <AmToggle
                    on={obj.on}
                    onClick={() => patchObject(activeChannel, { on: !obj.on })}
                    kind="m"
                    ariaLabel={`${chName(activeChannel)} im Raum aktiv`}
                  >
                    {obj.on ? 'ON' : 'OFF'}
                  </AmToggle>
                  <span className="am-hint" style={{ textAlign: 'center', maxWidth: 90 }}>
                    X {obj.x.toFixed(2)}<br />Y {obj.y.toFixed(2)}
                  </span>
                </div>
              </div>
            </>
          )}
          {activeTab === 'layout' && (
            <div style={{ marginTop: 12 }}>
              <p className="am-hint">
                Konfiguration: <b>{state.setup}</b> · Ausgabe: <b>{state.mode === 'ON_TOP' ? 'ON TOP' : 'SEPARATION'}</b>.
              </p>
              <SpatialRoomEditor disabled={!holder}
                sources={CHANNELS.map((c) => ({ id: c.id, name: c.name }))}
                onSourcePosition={(id, p) => {
                  // Raum-Meter → normierte Rack-Position (±1 = Wand), gleiche Engine-Pfade.
                  const room = readPluginSettings<{ widthM?: number; depthM?: number }>('spatial', { section: ROOM_SECTION });
                  const hw = (room?.widthM ?? 8) / 2, hd = (room?.depthM ?? 8) / 2;
                  patchObject(id as TrackType, { x: Math.max(-1, Math.min(1, p.x / hw)), y: Math.max(-1, Math.min(1, p.y / hd)) });
                }} />
            </div>
          )}
          {activeTab === 'paths' && (
            <div style={{ marginTop: 12 }}>
              <div className="am-row am-c" style={{ gap: 12 }}>
                <AmToggle
                  on={state.pathOn}
                  onClick={() => {if(!holder||recording)return;setPlayRecorded(false);setState((p) => ({ ...p, pathOn: !p.pathOn }));}}
                  kind="m"
                  ariaLabel="Pfad-Bewegung"
                >
                  PFAD
                </AmToggle>
                <AmKnob
                  size="s"
                  value={state.pathSpeed}
                  min={0}
                  max={1}
                  def={0.5}
                  unit="pct"
                  label="Tempo"
                  title="Geschwindigkeit der Kreisbewegung"
                  onChange={(v) => setState((p) => ({ ...p, pathSpeed: v }))}
                  disabled={!state.pathOn||!holder}
                />
              </div>
              <div className="am-row am-c" style={{gap:8,marginTop:12,flexWrap:'wrap'}}>
                <button type="button" className="am-tg" aria-pressed={recording} onClick={toggleRecording} disabled={!holder}>{recording?'STOP REC':'REC'}</button>
                <button type="button" className="am-tg" aria-pressed={playRecorded} disabled={!holder||!state.objects[activeChannel].on||!state.recordedPaths?.[activeChannel]||recording} onClick={()=>{setState(p=>({...p,pathOn:false}));setPlayRecorded(p=>!p);}}>{playRecorded?'STOP':'PLAY'}</button>
                <button type="button" className="am-tg" aria-pressed={loopRecorded} onClick={()=>setLoopRecorded(p=>!p)} disabled={!holder}>LOOP {loopRecorded?'ON':'OFF'}</button>
              </div>
              <p className="am-hint">Aufnahme: XY-Punkte des gewählten Kanals. Der aufgezeichnete Pfad wird mit den Plugin-Einstellungen gespeichert.</p>
              <p className="am-hint" style={{ marginTop: 8 }}>
                Der Pfad bewegt <b>{chName(activeChannel)}</b> auf einem Kreis und schreibt jede Position
                über <code>setSpatialPosition</code> in die Engine – hörbar, nicht nur als Animation.
              </p>
            </div>
          )}
        </div>
      </AmCard>

      {/* Übersicht */}
      <AmCard title="Ansicht" style={{ width: 160 }}>
        <div style={{ position: 'relative', width: 140, height: 140, background: 'var(--pn2)', border: '1px solid var(--ln2)', borderRadius: 'var(--r)' }}>
          {CHANNELS.map((c) => {
            const o = state.objects[c.id];
            if (!o.on) return null;
            return (
              <div
                key={c.id}
                style={{
                  position: 'absolute',
                  left: `${((o.x + 1) / 2) * 100}%`,
                  top: `${(1 - (o.y + 1) / 2) * 100}%`,
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  background: color,
                  transform: 'translate(-50%,-50%)',
                  boxShadow: `0 0 6px ${color}`,
                }}
                title={`${c.name} · X ${o.x.toFixed(2)} · Y ${o.y.toFixed(2)}`}
              />
            );
          })}
        </div>
        <span className="am-hint" style={{ marginTop: 6, display: 'block', textAlign: 'center' }}>
          {CHANNELS.filter((c) => state.objects[c.id].on).length} Objekte im Raum
        </span>
      </AmCard>
    </div>
  );
});
