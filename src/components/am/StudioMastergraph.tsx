/**
 * Mastergraph nach Entwurf – reine Ansicht des Main-Ausgangs
 * ===========================================================
 * Titel · laufende Wellenform des Main-Ausgangs · Zeit/BPM/Takt/Position/
 * Tonart/LUFS · L/R-Pegel. Ton auf Main startet nur ▶ im mixerMONK. Einziges
 * Bedienelement: „Capture“ (IDEA-2026-10-07-A, nur für den mixerMONK-Halter).
 * Werte kommen aus der Engine (UI-Takt, nie im Audio-Thread).
 */
import React, { useEffect, useRef, useState } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { readPluginSettings } from '../../utils/pluginSettings';
import { loadAutoloadSong } from '../../core/session/autoloadSong';
import { lufsLabel, tempoMapReadout, transportReadout } from '../MastergraphReadout';
import { EngineStatusBadge } from '../EngineStatusBadge';
import { LiveMeter, LiveText, type Listen } from './live';
import { useBackendWaveformFeed, waveformState } from '../../hooks/useBackendWaveform';
import { CaptureControl } from './CaptureControl';
import { readProjectTempoMap, readProjectTimeSignature } from '../../core/session/projectTimeSignature';
import type { TempoChange } from '../../core/audio/live/meter';
import { timeSignatureLabel, timeSignatureParts, type TimeSignature } from '../../core/audio/live/V2Metronome';

const HISTORY = 240;

interface Readout { seconds: number; lufs: number; lufsM: number; truePeak: number; l: number; r: number }
const EMPTY_READOUT: Readout = { seconds: 0, lufs: 0, lufsM: -Infinity, truePeak: 0, l: 0, r: 0 };

export const StudioMastergraph = React.memo(function StudioMastergraph({ bpm, isPlaying, mainHolder = false }: { bpm: number; isPlaying: boolean; mainHolder?: boolean }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  // Zeit, Lautheit und Pegel ändern sich je Takt: sie schreiben sich selbst, React zeichnet nur den Rahmen.
  const readout = useRef<Readout>(EMPTY_READOUT);
  const [listeners] = useState(() => new Set<() => void>());
  const [listen] = useState<Listen>(() => (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; });
  const [key, setKey] = useState('–');
  const [timeSig, setTimeSig] = useState<TimeSignature>('4/4');
  const [tempoMap, setTempoMap] = useState<TempoChange[]>([]);
  const [title] = useState(() => loadAutoloadSong()?.name ?? 'Main Out');
  // R16 §P3: the shared Main waveform comes from the finished backend block. Local
  // meters are no longer a substitute; when telemetry is missing the header says so.
  const { latest, state: waveState, clipped } = useBackendWaveformFeed();

  // Tonart aus dem Mixer-Stand (Session) – gleich auf allen Geräten.
  useEffect(() => {
    const read = () => {
      const k = (readPluginSettings('mixer') as { desk?: { key?: unknown } } | null)?.desk?.key;
      setKey(typeof k === 'string' ? k : '–');
      setTimeSig(readProjectTimeSignature());
      // TODO 2.6 I4: nur bei echter Änderung neu setzen (kein Render pro Sekunde).
      const map = readProjectTempoMap();
      setTempoMap((p) => (JSON.stringify(p) === JSON.stringify(map) ? p : map));
    };
    read();
    const id = window.setInterval(read, 1000);
    return () => window.clearInterval(id);
  }, []);

  // Wellenform als Verlauf des Main-Pegels (gemeinsamer Abgriff, src/core/audio/mainLevel.ts).
  useEffect(() => {
    const hist: number[] = Array(HISTORY).fill(0);
    const tick = () => {
      // L/R-Pegel und die geteilte Wellenform kommen ausschließlich aus dem fertigen
      // Backend-Master-Block. LUFS/True-Peak bleiben lokale Messalgorithmen und werden
      // im Kopf als solche gekennzeichnet; ohne Telemetrie zeigt die Anzeige "keine
      // Backend-Messung" statt eines lokalen Ersatzwerts.
      const live = waveformState(latest.current) === 'live' ? latest.current : null;
      const mv = audioEngine.readMeterValues();
      readout.current = {
        seconds: audioEngine.getTransportSeconds(),
        lufs: audioEngine.getLufsValue(),
        lufsM: mv ? mv.lufsM : -Infinity,
        truePeak: mv ? Math.max(mv.truePeakL, mv.truePeakR) : 0,
        l: live?.peakL ?? 0,
        r: live?.peakR ?? 0,
      };
      listeners.forEach((l) => l());
      hist.push(live ? Math.max(live.rmsL, live.rmsR) : 0);
      hist.shift();
      const cv = canvas.current;
      const g = cv?.getContext('2d');
      if (!cv || !g || cv.clientWidth < 4) return;
      const w = (cv.width = cv.clientWidth * devicePixelRatio);
      const h = (cv.height = cv.clientHeight * devicePixelRatio);
      g.clearRect(0, 0, w, h);
      g.strokeStyle = 'rgba(70,130,255,.10)';
      for (let x = 0; x < w; x += w / 16) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
      // Farbverlauf wie in der Vorlage (uiübersichtapp): Violett → Blau → Cyan → Grün.
      const grad = g.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, '#8b5cf6'); grad.addColorStop(0.35, '#3b82f6'); grad.addColorStop(0.7, '#22d3ee'); grad.addColorStop(1, '#4ade80');
      g.fillStyle = grad;
      const bw = w / HISTORY;
      for (let i = 0; i < HISTORY; i += 1) {
        const v = Math.max(0.015, hist[i]);
        const bh = v * h * 0.95;
        g.fillRect(i * bw, (h - bh) / 2, Math.max(1, bw - 0.6), bh);
      }
      g.fillStyle = '#ffffff';
      g.fillRect(w - 2 * devicePixelRatio, 0, 2 * devicePixelRatio, h);
    };
    tick();
    const id = window.setInterval(tick, isPlaying ? 60 : 400);
    return () => window.clearInterval(id);
  }, [isPlaying, latest, listeners]);

  const sig = timeSignatureParts(timeSig);
  const mapped = () => (tempoMap.length > 0 ? tempoMapReadout(readout.current.seconds, bpm, timeSig, tempoMap) : null);
  const at = () => mapped() ?? transportReadout(readout.current.seconds, bpm, sig.numerator, sig.denominator);
  const peakText = () => (readout.current.truePeak <= 0 ? '–' : `${(20 * Math.log10(readout.current.truePeak)).toFixed(1)} dB`);
  return (
    <>
      <section id="rack-mastergraph" className="am-box am-mp" aria-label="Mastergraph, nur Ansicht">
        <div className="am-mpt">
          <b>{title}</b>
          <small>Main Out · alle sehen dasselbe</small>
          <span className="am-tag">MASTERGRAPH · NUR ANSICHT</span>
          <span className="am-tag" data-waveform-source={waveState}
            title="Peak/RMS kommen aus dem fertigen Backend-Master-Block">
            {waveState === 'live' ? 'BACKEND-WAVEFORM' : waveState === 'stale' ? 'BACKEND-WAVEFORM VERALTET' : 'KEINE BACKEND-MESSUNG'}
            {waveState === 'live' && clipped > 0 ? ` · CLIP ${clipped}` : ''}
          </span>
          <div style={{ marginTop: 6 }}><EngineStatusBadge /></div>
          <CaptureControl mainHolder={mainHolder} />
        </div>
        <div className="am-mpw"><canvas ref={canvas} aria-hidden="true" /></div>
        <dl className="am-mpi" style={{ gridTemplateColumns: 'repeat(4, auto)' }}>
          <div><dt>ZEIT</dt><LiveText className="am-big" listen={listen} text={() => at().time} /></div>
          <div><dt>BPM</dt><LiveText listen={listen} text={() => (mapped()?.bpm ?? bpm).toFixed(1)} /></div>
          <div><dt>TAKT</dt><LiveText listen={listen} text={() => timeSignatureLabel(mapped()?.timeSig ?? timeSig)} /></div>
          <div><dt>TRANSPORT</dt><dd>{isPlaying ? 'PLAY' : 'STOP'}</dd></div>
          <div><dt>POSITION</dt><LiveText listen={listen} text={() => at().position} /></div>
          <div><dt>TONART</dt><dd>{key}</dd></div>
          <div><dt>LUFS S</dt><LiveText listen={listen} text={() => lufsLabel(readout.current.lufs)} /></div>
          <div><dt>LUFS M</dt><LiveText listen={listen} text={() => lufsLabel(readout.current.lufsM)} /></div>
          <div><dt>TRUE PEAK</dt><LiveText listen={listen} text={peakText} /></div>
        </dl>
        <div className="am-lrw" aria-label="Pegel Main L/R (getrennt)">
          <div className="am-sc"><span>0</span><span>-6</span><span>-12</span><span>-24</span><span>-48</span></div>
          <LiveMeter listen={listen} width={9} level={() => readout.current.l} peak={() => readout.current.l} />
          <LiveMeter listen={listen} width={9} level={() => readout.current.r} peak={() => readout.current.r} />
        </div>
      </section>
    </>
  );
});
