/**
 * recordMONK · Rack-Modul (Vorlage public/uidesign/uiübersichtapp.jpg, Zeile 16)
 * ==========================================================================
 * Eine Zeile: Eingang · Aufnahmeknopf + Zeit · laufende Wellenform · Takes ·
 * Format/Export (Bounce durch die Kette) · Pegel. Aufnahme-/Bounce-Logik wie bisher.
 */
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSamples } from '../context/SampleContext';
import { AudioSample } from '../data/samples';
import { usePluginState } from '../hooks/usePluginState';
import { useAudio } from '../context/AudioContext';
import { requestUserMedia } from '../utils/mediaDevices';
import { audioEngine } from '../utils/audioEngine';
import { markRecordingActive, throttleAnalysis } from '../utils/analysisThrottle';
import { openAudioActionMenu } from './AudioActionMenuHost';
import { sampleToContent } from '../core/audio/audioContent';
import { webRTCManager } from '../utils/WebRTCManager';
import { mergeKnown, readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { AmCard } from './am/amUi';
import { CountInControl, useCountIn } from './am/CountIn';
import { TakeLaneRows, type TakeWave } from './am/TakeLaneRows';
import { computePeaks, toMonoChunked } from '../utils/audioAnalyzer';
import { onMainLevel, readMainLevel } from '../core/audio/mainLevel';
import { LiveMeter } from './am/live';
import { RecorderBigView } from './RecorderBigView';
import { useBigView } from '../hooks/useBigView';
import { bounceThroughPluginChain } from '../audio/pluginChainBounce';
import { sessionBounceSnapshots } from '../plugins/bounceSettings';
import { useModuleState } from '../context/ModuleStateContext';
import { encodeWav } from '../utils/wavEncode';
import { buildRetroTake, retroTakeWav, RETRO_TAKE_SECONDS } from '../core/capture/retroTake';
import {
  addTakeToLane, compSegments, compTakeIds, cutFrames, laneGrid, laneTempoOf, punchContextFrames, renderCompChunks, sanitizePunchRange, sanitizeTakeLaneState, setCompSegment,
  type LaneTake, type PunchRange, type TakeLane, type TakeLaneState,
} from '../core/capture/takeLanes';
import { FrameTakeRecorder, takeWindow } from '../core/capture/frameTake';
import { buildRetroMidi, retroMidiWindow } from '../core/capture/retroMidi';
import { readProjectTempoMap, readProjectTimeSignature } from '../core/session/projectTimeSignature';
import { timeSignatureParts } from '../core/audio/live/V2Metronome';
import type { TempoChange } from '../core/audio/live/meter';
import { buildStemExport, stemDownloadFiles } from '../core/capture/stemExport';
import { downloadStemPackage, stemPackageZip, type StemPackage } from '../utils/stemPackage';
import { downloadBlob } from '../utils/userExport';
import {
  browserRecordingDownloadDeps,
  DEFAULT_RECORD_EXPORT_FORMAT,
  downloadRecording,
  encodeRecordExport,
  exportFileName,
  isRecordExportFormat,
  isServerAudioUrl,
  RECORD_EXPORT_FORMATS,
  type RecordExportFormat,
} from '../utils/recordingDownload';

interface Take {
  id: number;
  name: string;
  duration: string;
  size: string;
  date: string;
  /** Blob-URL der fertigen Aufnahme (für die einheitliche Audio-Interaktion). */
  url?: string;
  /** Bibliotheks-ID: darüber kommt nach dem Upload die Server-Adresse (WAV-Download). */
  sampleId?: string;
}

// J1: Exportformat ist Plugin-Einstellung der Session (nicht lokal/Browser-Speicher).
const RECORD_DEFAULTS = { inputSource: 'MASTER_OUT', exportFormat: DEFAULT_RECORD_EXPORT_FORMAT as string };
/** Tempo der Lane; alte Lanes ohne Eintrag rechnen mit dem heutigen Projektstand. */
const tempoOfLane = (lane: TakeLane): TempoChange[] => lane.tempo ?? laneTempoOf(lane, currentBpm(), readProjectTimeSignature(), readProjectTempoMap());
const readLanes = (raw: unknown): TakeLaneState => sanitizeTakeLaneState(raw && typeof raw === 'object' ? (raw as { takeLanes?: unknown }).takeLanes : null);
const currentBpm = (): number => {
  const b = (audioEngine as { getBpm?: () => number }).getBpm?.();
  return typeof b === 'number' && Number.isFinite(b) && b > 0 ? b : 120;
};
const readCountIn = (raw: unknown): unknown => (raw && typeof raw === 'object' ? (raw as { countInBars?: unknown }).countInBars : 0);
const readExportFormat = (raw: unknown): RecordExportFormat => {
  const f = mergeKnown(RECORD_DEFAULTS, raw).exportFormat;
  return isRecordExportFormat(f) ? f : DEFAULT_RECORD_EXPORT_FORMAT;
};

/** I2/J2: Abholintervall des Capture-Rings (Ring 60 s + 1 s Schutz → großzügig). */
const TAP_POLL_MS = 500;

interface RecSession {
  recorder: MediaRecorder | null;
  frame: FrameTakeRecorder | null;
  punch: PunchRange | null;
  /** Tempo im Punch-Bereich beim Start der Aufnahme (gehört zur Lane). */
  punchTempo: TempoChange[] | undefined;
  punchWin: { inFrame: number; outFrame: number } | null;
  /** MediaRecorder-Rückfall: geschätzter Startframe (`currentTime`). */
  startFrame: number | null;
  /** Gemeldete Eins nach dem Vorzähler (hörbarer Frame). */
  downbeatFrame: number | null;
  discard: boolean;
  pollTimer: ReturnType<typeof setInterval> | null;
  markArmed: boolean;
}

/** TODO J5: feste Kapazität des Stem-Abgriffs (Puffer wird beim Scharfschalten angelegt). */
const STEM_CAPTURE_SECONDS = 60;

const INPUT_SOURCES = ['MASTER_OUT', 'VOCAL_STEM', 'DRUM_BUS', 'SYNTH_GROUP'] as const;

/** Format, das MediaRecorder hier tatsächlich verwendet (gleiche Reihenfolge wie beim Start). */
function detectRecordFormat(): string {
  try {
    if (typeof MediaRecorder === 'undefined') return 'nicht verfügbar';
    const t = ['audio/wav', 'audio/webm;codecs=pcm', 'audio/webm;codecs=opus'].find((m) => MediaRecorder.isTypeSupported(m));
    if (t === 'audio/wav') return 'WAV';
    if (t === 'audio/webm;codecs=pcm') return 'WebM · PCM';
    if (t === 'audio/webm;codecs=opus') return 'WebM · Opus';
    return 'Browser-Standard';
  } catch {
    return 'Browser-Standard';
  }
}

const RecMeters = React.memo(function RecMeters() {
  return (
    <div className="am-recvm" aria-label="Main-Pegel">
      <LiveMeter level={() => readMainLevel().level} peak={() => readMainLevel().peak} />
      <LiveMeter level={() => readMainLevel().level} peak={() => readMainLevel().peak} />
    </div>
  );
});

/**
 * Laufende Wellenform des Main-Ausgangs (Spitzenwert je UI-Takt, ~60 ms) –
 * liest den gemeinsamen Main-Pegel-Abgriff, berührt den Audio-Pfad nicht.
 */
const RecScope = React.memo(function RecScope({ recording }: { recording: boolean }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const hist = useRef<number[]>([]);
  const color = useRef<string | null>(null);
  useEffect(() => onMainLevel(() => {
    const h = hist.current;
    h.push(readMainLevel().raw);
    if (h.length > 400) h.shift();
    const cv = ref.current;
    if (!cv) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth || 300;
    const ht = cv.clientHeight || 70;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(ht * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(ht * dpr);
    }
    const g = cv.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, ht);
    const mid = ht / 2;
    g.fillStyle = 'rgba(110,140,200,.25)';
    g.fillRect(0, mid, w, 1);
    color.current ??= getComputedStyle(cv).getPropertyValue('--c').trim() || '#4cc9f0';
    g.fillStyle = recording ? '#ff4d4d' : color.current;
    const n = Math.min(h.length, Math.floor(w / 2));
    for (let i = 0; i < n; i++) {
      const v = h[h.length - n + i];
      const a = Math.max(1, v * (mid - 2));
      g.fillRect(w - (n - i) * 2, mid - a, 1.5, a * 2);
    }
  }), [recording]);
  return <canvas ref={ref} className="am-cv am-recscope" aria-label="Wellenform des Main-Ausgangs" />;
});

export const RecorderTerminal = React.memo(function RecorderTerminal() {
  const { addSample, getSampleById } = useSamples();
  const { audioContext } = useAudio();
  const { moduleStates } = useModuleState();
  const { lockStatus } = usePluginState('record', 'PRO');
  const [isRecording, setIsRecording] = useState(false);
  const [recordTime, setRecordTime] = useState(0);
  const [takes, setTakes] = useState<Take[]>([]);
  // Beständige Plugins: gewählte Aufnahmequelle bleibt für den nächsten Halter
  // (Aufnahmen selbst sind Audiodaten und gehen in die Bibliothek).
  const [inputSource, setInputSource] = useState(() => mergeKnown(RECORD_DEFAULTS, readPluginSettings('record')).inputSource);
  const [exportFormat, setExportFormat] = useState<RecordExportFormat>(() => readExportFormat(readPluginSettings('record')));
  // TODO 2.6 I2: Vorzähler-Einstellung im Session-Plugin-Stand.
  const countIn = useCountIn(readCountIn(readPluginSettings('record')));
  // J2: Punch-Bereich, Take-Lanes und Comp-Liste im Session-Plugin-Stand.
  const [lanes, setLanes] = useState<TakeLaneState>(() => readLanes(readPluginSettings('record')));
  const [compByBeat, setCompByBeat] = useState(false);
  const lanesRef = useRef(lanes);
  lanesRef.current = lanes;
  useEffect(() => {
    writePluginSettings('record', { inputSource, exportFormat, countInBars: countIn.bars, takeLanes: lanes });
  }, [inputSource, exportFormat, countIn.bars, lanes]);
  useLivePluginSettings('record', (raw) => {
    setInputSource(mergeKnown(RECORD_DEFAULTS, raw).inputSource);
    setExportFormat(readExportFormat(raw));
    countIn.setBars(readCountIn(raw));
    setLanes(readLanes(raw));
  });
  const [compBusy, setCompBusy] = useState(false);
  const [compInfo, setCompInfo] = useState<string | null>(null);
  const [bounceBusy, setBounceBusy] = useState(false);
  const [bounceInfo, setBounceInfo] = useState<string | null>(null);
  const masterDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  /** I2/J2: laufende Aufnahme (Tap- oder MediaRecorder-Pfad, Eins, Punch-Fenster). */
  const sessionRef = useRef<RecSession | null>(null);
  const [retroInfo, setRetroInfo] = useState<string | null>(null);
  // TODO J5: kanalgetrennte Stem-Aufnahme (nur Halter). Paket bleibt im
  // Arbeitsspeicher und in der Server-Bibliothek; Download nur auf Klick.
  const [stemArmed, setStemArmed] = useState(false);
  const [stemPkg, setStemPkg] = useState<StemPackage | null>(null);
  const [stemInfo, setStemInfo] = useState<string | null>(null);
  const recordFormat = useMemo(detectRecordFormat, []);

  // G6: Hintergrundanalyse ruht während der Aufnahme.
  useEffect(() => (isRecording ? markRecordingActive() : undefined), [isRecording]);

  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    if (isRecording) {
      interval = setInterval(() => setRecordTime(prev => prev + 1), 1000);
    } else {
      setRecordTime(0);
    }
    return () => clearInterval(interval);
  }, [isRecording]);

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = (seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  /** Take → AudioSample-Hülle (referenziert nur die vorhandene Blob-URL). */
  const takeToSample = (take: Take): AudioSample => ({
    id: `take-${take.id}`,
    name: take.name,
    category: 'mids',
    type: 'Recording',
    url: take.url,
    description: `Aufnahme vom ${take.date} · ${take.duration}`,
    parameters: {},
  });

  /** Laufende Aufnahme beenden/verwerfen: Poll, Punch-Marke, Recorder, Stream. */
  const releaseSession = useCallback((discard: boolean) => {
    const s = sessionRef.current;
    if (!s) return;
    if (discard) s.discard = true;
    if (s.pollTimer !== null) { clearInterval(s.pollTimer); s.pollTimer = null; }
    if (s.markArmed) { audioEngine.v2LiveSink.cancelFrameMark(); s.markArmed = false; }
    const rec = s.recorder;
    if (rec && rec.state !== 'inactive') { try { rec.stop(); } catch { /* schon gestoppt */ } }
    if (rec && masterDestRef.current === null) rec.stream.getTracks().forEach((t) => t.stop());
    if (masterDestRef.current) {
      audioEngine.disconnectMasterStreamDestination(masterDestRef.current);
      masterDestRef.current = null;
    }
  }, []);

  /** Stream-Ressourcen freigeben, wenn der Vorzähler abbricht (nichts aufgenommen). */
  const releasePending = useCallback(() => {
    releaseSession(true);
    sessionRef.current = null;
  }, [releaseSession]);

  const stopRef = useRef<() => void>(() => undefined);
  const isHolder = lockStatus.active && lockStatus.lockedBy === webRTCManager.userId;
  const startRecording = useCallback(async () => {
    if (lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId) return;
    if (countIn.counting || sessionRef.current) return;
    const rate = audioContext?.sampleRate ?? 0;
    // J2: Punch auf der ABSOLUTEN Transport-Taktposition (Takt 1 = erster Step 0).
    const punch = lanesRef.current.punch.enabled ? sanitizePunchRange(lanesRef.current.punch) : null;
    let punchWin: { inFrame: number; outFrame: number } | null = null;
    let punchTempo: TempoChange[] | undefined;
    if (lanesRef.current.punch.enabled) {
      const anchor = audioEngine.audibleTransportStart();
      punchWin = punch && audioContext && anchor ? punchContextFrames({
        range: punch, transportStartFrame: anchor.frame, bpm: anchor.bpm, timeSignature: readProjectTimeSignature(),
        tempoMap: readProjectTempoMap(), sampleRate: rate,
      }) : null;
      if (punch && anchor) punchTempo = laneTempoOf(punch, anchor.bpm, readProjectTimeSignature(), readProjectTempoMap());
      if (!punchWin || !audioContext) {
        setCompInfo('Punch: Transport muss laufen.');
        return;
      }
      if (punchWin.inFrame <= Math.round(audioContext.currentTime * rate)) {
        setCompInfo(`Punch-in (Takt ${punch!.inBar}) liegt schon zurück – späteren Takt wählen.`);
        return;
      }
    }

    try {
      // I2/J2: Main-Ausgang frame-genau über den Capture-Tap (gemessener erster Frame).
      const tap = audioContext && inputSource === 'MASTER_OUT' ? audioEngine.frameTakeSource() : null;
      let frame: FrameTakeRecorder | null = tap ? new FrameTakeRecorder(tap) : null;
      if (frame && !frame.start()) frame = null;
      let recorder: MediaRecorder | null = null;
      if (!frame) {
        // Rückfall (Mikrofon/Line oder kein SharedArrayBuffer): MediaRecorder.
        let stream: MediaStream;
        if (audioContext && inputSource === 'MASTER_OUT') {
          const dest = audioEngine.createMasterStreamDestination();
          if (!dest) throw new Error('Master-Stream-Destination konnte nicht erstellt werden (kein AudioContext/V2-Sink).');
          masterDestRef.current = dest;
          stream = dest.stream;
        } else {
          stream = await requestUserMedia({ audio: true });
        }
        // Task 13: Bevorzugung eines verlustfreien Formats, falls verfügbar.
        const preferred = ['audio/wav', 'audio/webm;codecs=pcm', 'audio/webm;codecs=opus']
          .find(t => MediaRecorder.isTypeSupported(t)) ?? '';
        recorder = new MediaRecorder(stream, { mimeType: preferred });
        chunksRef.current = [];
        recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      }
      const session: RecSession = {
        recorder, frame, punch, punchWin,
        punchTempo,
        startFrame: null, downbeatFrame: null, discard: false, pollTimer: null, markArmed: false,
      };
      sessionRef.current = session;
      if (frame) session.pollTimer = setInterval(() => frame!.poll(), TAP_POLL_MS);
      if (recorder) recorder.onstop = () => { void finishTake(session); };

      const begin = () => {
        if (sessionRef.current !== session) return;
        setIsRecording(true);
        setCompInfo(null);
        // J2: automatischer Stopp am Punch-out (Audio-Thread-Meldung am hörbaren Frame).
        if (punchWin) session.markArmed = audioEngine.v2LiveSink.armFrameMark(punchWin.outFrame, () => {
          session.markArmed = false;
          if (sessionRef.current === session) stopRef.current();
        });
      };
      if (punch || countIn.bars === 0) {
        // Punch: Pre-Roll = alles vor Punch-in, kein Vorzähler nötig.
        if (recorder) {
          recorder.start(100);
          if (audioContext) session.startFrame = Math.round(audioContext.currentTime * rate);
        }
        begin();
        return;
      }
      // TODO 2.6 I2: Count-in – Aufnahme läuft schon, Take beginnt auf der gemeldeten Eins.
      if (recorder && audioContext) {
        recorder.start(100);
        session.startFrame = Math.round(audioContext.currentTime * rate);
      }
      countIn.run((start) => {
        if (sessionRef.current !== session) return;
        if (recorder && recorder.state === 'inactive') recorder.start(100);
        session.downbeatFrame = start.frame;
        begin();
      }, releasePending);
    } catch (err) {
      console.error('Failed to start recording:', err);
      releasePending();
    }
// eslint-disable-next-line react-hooks/exhaustive-deps -- bewusst beibehalten (Runde 3, Hook-Deps werden separat auditiert)
  }, [audioContext, inputSource, lockStatus, takes.length, recordTime, addSample, countIn.run, countIn.counting, countIn.bars, releasePending]);

  /**
   * Take abschließen: Tap-PCM (gemessener Startframe) oder dekodierter
   * MediaRecorder-Blob (Startframe geschätzt), dann frame-genau auf Eins bzw.
   * [Punch-in, Punch-out) schneiden; Ergebnis 32-Bit-Float-WAV.
   */
  const finishTake = async (session: RecSession) => {
    if (session.discard) return;
    const rate = audioContext?.sampleRate ?? 0;
    let blob: Blob | null = null;
    let ext = 'wav';
    let punchTake = false;
    const from = session.punchWin?.inFrame ?? session.downbeatFrame;
    const to = session.punchWin?.outFrame ?? null;
    const cut = (chs: Float32Array[], takeStart: number, takeRate: number): Blob => {
      const win = from !== null && rate > 0 ? takeWindow({ takeStartFrame: takeStart, fromFrame: from, toFrame: to, contextRate: rate, takeRate }) : null;
      if (win && session.punchWin) punchTake = true;
      return encodeWav(win ? cutFrames(chs, win.start, win.end ?? chs[0].length) : chs, takeRate, { format: 'float32' });
    };
    if (session.frame) {
      const t = session.frame.finish();
      if (!t) return;
      if (t.lost > 0) console.warn(`[record] ${t.lost} Frames im Capture-Ring verpasst (als Stille eingefügt).`);
      blob = cut(t.channels, t.startFrame, t.sampleRate);
    } else {
      blob = new Blob(chunksRef.current, { type: 'audio/webm' });
      ext = 'webm';
      if (audioContext && session.startFrame !== null && from !== null) {
        try {
          const buf = await audioContext.decodeAudioData(await blob.arrayBuffer());
          const chs = Array.from({ length: Math.min(2, buf.numberOfChannels) }, (_, i) => buf.getChannelData(i));
          blob = cut(chs, session.startFrame, buf.sampleRate);
          ext = 'wav';
        } catch (e) {
          console.warn('[record] Count-in-/Punch-Schnitt nicht möglich – Take ungekürzt.', e);
        }
      }
    }
    const url = URL.createObjectURL(blob);
    const sizeMB = (blob.size / (1024 * 1024)).toFixed(1);
    const stamp = Date.now();
    const newTake: Take = {
      id: stamp,
      name: `${inputSource}_Take_${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`,
      duration: formatTime(recordTime),
      size: `${sizeMB} MB`,
      date: new Date().toISOString().split('T')[0],
      url,
      sampleId: `rec-${stamp}`,
    };
    setTakes(prev => [newTake, ...prev]);
    const newSample: AudioSample = {
      id: `rec-${stamp}`,
      name: newTake.name,
      category: 'mids',
      type: 'Recording',
      url,
      description: `Master recording from ${inputSource}`,
      parameters: {}
    };
    addSample(newSample);
    if (punchTake && session.punch) {
      const userId = webRTCManager.userId;
      const laneTake: LaneTake = { id: `take-${stamp}`, sampleId: newSample.id, owner: userId, created: new Date(stamp).toISOString(), ...session.punch };
      setLanes((prev) => addTakeToLane(prev, laneTake, userId, userId, session.punchTempo) ?? prev);
    }
  };

  const handleStop = useCallback(() => {
    // TODO 2.6 I2: Stopp während des Vorzählens → abbrechen, nichts aufnehmen.
    if (countIn.counting) {
      countIn.cancel();
      releasePending();
      return;
    }
    const s = sessionRef.current;
    if (!s) return;
    sessionRef.current = null;
    setIsRecording(false);
    releaseSession(false);
    // Tap-Take sofort abschließen; MediaRecorder schließt über onstop ab.
    if (s.frame) void finishTake(s);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- finishTake liest nur Refs/aktuelle Werte
  }, [countIn, releasePending, releaseSession]);
  stopRef.current = handleStop;

  /**
   * Bounce durch die Signalkette: Das auf Kanal 1 geladene Lied läuft offline
   * durch die 16 Adapter in Kettenreihenfolge (Quellen → Mixer → Nachbearbeitung
   * → Recorder → Ausgang) und kommt als WAV in die Takes. Damit ist die Kette
   * hörbar, bevor sie im Live-Pfad hängt – und der Live-Umzug ist danach ein
   * Umzug derselben Ordnung, kein Blindflug.
   */
  const bounceThroughChain = useCallback(async () => {
    if (bounceBusy) return;
    const url = audioEngine.firstTitleUrl();
    if (!url) {
      setBounceInfo('Kein Lied auf dem Mischpult – erst einen Titel laden.');
      return;
    }
    setBounceBusy(true);
    setBounceInfo('Bounce läuft …');
    try {
      const channels = await audioEngine.getMusicSampleChannels(url);
      if (!channels || channels.length === 0) {
        setBounceInfo('Quelle nicht lesbar.');
        return;
      }
      const result = await bounceThroughPluginChain(channels, {
        sampleRate: audioContext?.sampleRate ?? 48000,
        // Gleicher Parameterstand wie live (Session-Plugin-Settings), sonst weicht der Export ab.
        snapshots: sessionBounceSnapshots(undefined, moduleStates),
      });
      const failed = Object.keys(result.failures ?? {});
      // J1: Bounce folgt der Recorder-Formatwahl (16/24 Bit TPDF, 32f, FLAC über den Server).
      const encoded = await encodeRecordExport(
        result.output, result.sampleRate, exportFormat,
        `Chain_Bounce_${new Date().toISOString().replace(/[:.]/g, '-')}`, (u, init) => fetch(u, init),
      );
      const blob = encoded.blob;
      const stamp = Date.now();
      const newTake: Take = {
        id: stamp,
        name: encoded.fileName,
        duration: formatTime(Math.round(result.durationSeconds)),
        size: `${(blob.size / (1024 * 1024)).toFixed(1)} MB`,
        date: new Date().toISOString().split('T')[0],
        url: URL.createObjectURL(blob),
        sampleId: `bounce-${stamp}`,
      };
      setTakes(prev => [newTake, ...prev]);
      // Neues Audio geht still in die Bibliothek (Server) – Quelle für den WAV-Download.
      addSample({
        id: `bounce-${stamp}`,
        name: newTake.name,
        category: 'mids',
        type: 'Recording',
        url: newTake.url,
        description: 'Bounce durch die Plugin-Kette',
        parameters: {},
      });
      setBounceInfo(`Fertig: ${result.renderedFrames} Frames durch ${result.order.length} Plugins · ${RECORD_EXPORT_FORMATS.find((f) => f.id === encoded.format)?.label ?? encoded.format}.${failed.length > 0 ? ` Achtung: ${failed.map((id) => `${id}MONK`).join(', ')} ausgefallen, dort lief das Signal unverändert durch.` : ''}`);
    } catch (e) {
      setBounceInfo(`Bounce fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      setBounceBusy(false);
    }
  }, [audioContext, bounceBusy, addSample, moduleStates, exportFormat]);

  /**
   * J3: „Letzte 60 s übernehmen" – nur der Halter. PCM direkt aus dem
   * Capture-Ring, als 32-Bit-Float-WAV (bitgleich) in Takes und Bibliothek
   * (Server); der Download wählt danach das Format.
   */
  const toggleStemCapture = useCallback(() => {
    if (!isHolder) return;
    if (!stemArmed) {
      if (!audioEngine.armStemCapture(STEM_CAPTURE_SECONDS)) {
        setStemInfo('Stem-Abgriff nicht verfügbar (V2-Sink/SharedArrayBuffer fehlt).');
        return;
      }
      setStemArmed(true);
      setStemInfo(`Stem-Aufnahme läuft (max. ${STEM_CAPTURE_SECONDS} s).`);
      return;
    }
    setStemArmed(false);
    const data = audioEngine.stopStemCapture();
    const ts = timeSignatureParts(readProjectTimeSignature());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const t0 = data && data.sampleRate > 0 ? data.startFrame / data.sampleRate : 0;
    const events = data && data.sampleRate > 0 ? audioEngine.captureEventsBetween?.(t0, t0 + data.frames / data.sampleRate, true) ?? [] : [];
    const result = data ? buildStemExport({
      data, format: exportFormat, isHolder, bpm: currentBpm(), events,
      timeSignature: [ts.numerator, ts.denominator], baseName: `Stems_${stamp}`,
      // TODO 2.6 I4: Tempo-Map + Takt-1-Anker (exakter Transport-Start-Frame).
      tempoMap: readProjectTempoMap(), transportStartSec: audioEngine.stemTransportStartSeconds,
    }) : null;
    if (!result) {
      setStemInfo('Keine Stems aufgenommen (alle Kanäle still).');
      return;
    }
    setStemPkg(result.pkg);
    // Wie andere Takes automatisch in die Bibliothek (Server).
    result.pkg.files.forEach((f, i) => {
      if (!f.fileName.endsWith('.wav')) return;
      addSample({
        id: `stem-${stamp}-${i}`,
        name: f.fileName,
        category: 'mids',
        type: 'Recording',
        url: URL.createObjectURL(f.blob),
        description: `Stem ${result.pkg.manifest.channels[i]?.name ?? ''} · Start ${result.pkg.manifest.startFrame}`,
        parameters: {},
      });
    });
    const m = result.pkg.manifest;
    setStemInfo(`${m.channels.length} Stems · ${m.frames} Frames · ${m.sampleRate} Hz${result.flacOnDownload ? ' · FLAC beim Download (Server)' : ''} · MIDI ${result.midiNotes} Noten${data?.full ? ' · Kapazität erreicht' : ''}`);
  }, [isHolder, stemArmed, exportFormat, addSample]);

  const [stemBusy, setStemBusy] = useState(false);
  /** Download nur auf Klick; FLAC über den Server, optional als ein ZIP. */
  const exportStems = useCallback(async (asZip: boolean) => {
    if (!isHolder || !stemPkg || stemBusy) return;
    setStemBusy(true);
    try {
      const files = await stemDownloadFiles(stemPkg, exportFormat, (u, init) => fetch(u, init));
      if (asZip) {
        const base = files.find((f) => f.fileName.endsWith('.json'))?.fileName.replace(/\.json$/, '') ?? 'audioMONASTRY-stems';
        downloadBlob(await stemPackageZip(files), `${base}.zip`);
        setStemInfo(`ZIP mit ${files.length} Dateien exportiert.`);
      } else {
        const n = downloadStemPackage({ ...stemPkg, files });
        setStemInfo(`${n} Dateien exportiert.`);
      }
    } catch (e) {
      setStemInfo(`Stem-Export fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      setStemBusy(false);
    }
  }, [isHolder, stemPkg, stemBusy, exportFormat]);

  // Halterwechsel/Verlassen beendet eine laufende Stem-Aufnahme.
  useEffect(() => {
    if (stemArmed && !isHolder) { audioEngine.stopStemCapture(); setStemArmed(false); }
  }, [stemArmed, isHolder]);
  const stemArmedRef = useRef(false);
  stemArmedRef.current = stemArmed;
  useEffect(() => () => { if (stemArmedRef.current) audioEngine.stopStemCapture(); }, []);

  const takeRetro = useCallback(() => {
    if (!isHolder) return;
    const ring = audioEngine.readCaptureAudio(RETRO_TAKE_SECONDS);
    const take = ring ? buildRetroTake(() => ring.channels, ring.sampleRate) : null;
    if (!take) {
      setRetroInfo('Capture-Ring nicht verfügbar oder leer.');
      return;
    }
    const blob = retroTakeWav(take);
    const stamp = Date.now();
    const newTake: Take = {
      id: stamp,
      name: `Retro_Take_${new Date().toISOString().replace(/[:.]/g, '-')}.wav`,
      duration: formatTime(Math.round(take.frames / take.sampleRate)),
      size: `${(blob.size / (1024 * 1024)).toFixed(1)} MB`,
      date: new Date().toISOString().split('T')[0],
      url: URL.createObjectURL(blob),
      sampleId: `retro-${stamp}`,
    };
    setTakes(prev => [newTake, ...prev]);
    addSample({
      id: newTake.sampleId!,
      name: newTake.name,
      category: 'mids',
      type: 'Recording',
      url: newTake.url,
      description: `Rückwirkende Aufnahme (letzte ${RETRO_TAKE_SECONDS} s Main)`,
      parameters: {},
    });
    // J3: dazu die letzten 16 Takte Eingaben und Sequencer-Steps (Capture-Ring) als SMF, Fensterende = Take-Ende.
    let midiInfo = '';
    const endSec = typeof ring!.endFrame === 'number' ? ring!.endFrame / take.sampleRate : audioContext?.currentTime ?? null;
    const bpm = currentBpm();
    const timeSignature = readProjectTimeSignature();
    const tempoMap = readProjectTempoMap();
    const transportStartSec = audioEngine.transportStartSeconds ?? null;
    const win = endSec !== null ? retroMidiWindow({ endSec, bpm, timeSignature, tempoMap, transportStartSec }) : null;
    if (win) {
      const events = audioEngine.captureEventsBetween?.(win.startSec, win.endSec) ?? [];
      const midi = buildRetroMidi({ events, window: win, bpm, timeSignature, tempoMap, transportStartSec });
      addSample({
        id: `retro-${stamp}-midi`,
        name: newTake.name.replace(/\.wav$/, '.mid'),
        category: 'mids',
        type: 'Recording (MIDI)',
        url: URL.createObjectURL(new Blob([midi.smf as BlobPart], { type: 'audio/midi' })),
        description: `Rückwirkende Eingaben und Sequencer-Steps (letzte 16 Takte${win.startBar ? ` ab Takt ${win.startBar}` : ''})`,
        parameters: {},
      });
      midiInfo = ` · MIDI ${midi.notes} Noten`;
    }
    setRetroInfo((take.complete ? `Übernommen: ${take.frames} Frames.` : `Ring noch nicht voll: ${take.frames} Frames übernommen.`) + midiInfo);
  }, [isHolder, addSample, audioContext]);

  /** J2: Halter ändert Punch-Bereich / Comp (Session-Stand; Nicht-Halter: kein Effekt). */
  const updatePunch = useCallback((patch: Partial<TakeLaneState['punch']>) => {
    if (!isHolder) return;
    setLanes((prev) => {
      const next = { ...prev.punch, ...patch };
      const range = sanitizePunchRange(next);
      return range ? { ...prev, punch: { enabled: next.enabled, ...range } } : prev;
    });
  }, [isHolder]);
  const pickComp = useCallback((laneId: string, bar: number, takeId: string | null, beat?: { index: number; count: number }) => {
    const me = webRTCManager.userId;
    setLanes((prev) => setCompSegment(prev, laneId, bar, takeId, me, isHolder ? me : null, beat) ?? prev);
  }, [isHolder]);

  /** J2: Wellenform eines Lane-Takes (nur Arbeitsspeicher, je Bibliotheks-ID einmal gerechnet). */
  const waveCache = useRef(new Map<string, Promise<TakeWave | null>>());
  const loadTakeWave = useCallback((take: LaneTake, url: string): Promise<TakeWave | null> => {
    if (!audioContext) return Promise.resolve(null);
    const cached = waveCache.current.get(take.sampleId);
    if (cached) return cached;
    const wave = (async () => {
      try {
        const buf = await audioContext.decodeAudioData(await (await fetch(url)).arrayBuffer());
        // Rechnet in kleinen Stücken, auch bei laufendem Transport (kurze Takes).
        const free = { isBlocked: () => false };
        const mono = await throttleAnalysis(toMonoChunked(buf), free);
        return { peaks: await throttleAnalysis(computePeaks(mono.ch), free), seconds: mono.ch.length / mono.sr };
      } catch (e) {
        console.warn('[record] Wellenform nicht verfügbar:', e);
        waveCache.current.delete(take.sampleId);
        return null;
      }
    })();
    waveCache.current.set(take.sampleId, wave);
    return wave;
  }, [audioContext]);

  /** J2: „Comp rendern" – neuer Take aus den gewählten Segmenten; Originale bleiben. */
  const renderLaneComp = useCallback(async (lane: TakeLane) => {
    if (!isHolder || compBusy || !audioContext) return;
    setCompBusy(true);
    setCompInfo('Comp wird gerendert …');
    try {
      const used = compTakeIds(lane.comp);
      const pcm = new Map<string, Float32Array[]>();
      let rate = audioContext.sampleRate;
      for (const t of lane.takes) {
        if (!used.has(t.id)) continue;
        const url = getSampleById(t.sampleId)?.url;
        if (!url) throw new Error(`Take ${t.id} nicht in der Bibliothek`);
        const buf = await audioContext.decodeAudioData(await (await fetch(url)).arrayBuffer());
        rate = buf.sampleRate;
        pcm.set(t.id, Array.from({ length: Math.min(2, buf.numberOfChannels) }, (_, i) => buf.getChannelData(i)));
      }
      // J2: Grenzen aus dem Tempo der Lane; Rendern stückweise, Main-Thread bleibt frei.
      const { comp, barBounds } = compSegments(lane, laneGrid(lane, tempoOfLane(lane)).bounds, rate);
      const out = await throttleAnalysis(
        renderCompChunks({ comp, takes: pcm, barFrames: 1, barBounds, sampleRate: rate }),
        { isBlocked: () => false },
      );
      const blob = encodeWav(out, rate, { format: 'float32' });
      const stamp = Date.now();
      const sampleId = `comp-${stamp}`;
      const url = URL.createObjectURL(blob);
      const name = `Comp_T${lane.inBar}-${lane.outBar}_${new Date(stamp).toISOString().replace(/[:.]/g, '-')}.wav`;
      setTakes(prev => [{ id: stamp, name, duration: formatTime(Math.round(out[0].length / rate)), size: `${(blob.size / (1024 * 1024)).toFixed(1)} MB`, date: new Date(stamp).toISOString().split('T')[0], url, sampleId }, ...prev]);
      addSample({ id: sampleId, name, category: 'mids', type: 'Recording', url, description: `Comp aus Lane Takt ${lane.inBar}–${lane.outBar}`, parameters: {} });
      const me = webRTCManager.userId;
      const laneTake: LaneTake = { id: `take-${stamp}`, sampleId, owner: me, created: new Date(stamp).toISOString(), inBar: lane.inBar, outBar: lane.outBar };
      setLanes((prev) => addTakeToLane(prev, laneTake, me, me, lane.tempo) ?? prev);
      setCompInfo(`Comp fertig: ${out[0].length} Frames.`);
    } catch (e) {
      setCompInfo(`Comp fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      setCompBusy(false);
    }
  }, [isHolder, compBusy, audioContext, getSampleById, addSample]);

  /** Server-Adresse eines Takes (nach dem Upload in die Bibliothek), sonst null. */
  const serverUrlOf = useCallback((take: Take): string | null => {
    const url = take.sampleId ? getSampleById(take.sampleId)?.url : undefined;
    return isServerAudioUrl(url) ? url : null;
  }, [getSampleById]);
  /** Vom Server abgelehnt (z. B. langer Bounce über dem Upload-Limit): die Kopie im Fenster ist die einzige. */
  const onlyHere = useCallback((take: Take) => Boolean(take.url && take.sampleId && getSampleById(take.sampleId)?.uploadFailed), [getSampleById]);

  /**
   * STORE-P1-001: Take als WAV herunterladen – ausdrückliche Nutzeraktion,
   * Audio direkt vom Server, nichts bleibt im Browser liegen.
   */
  const [downloadInfo, setDownloadInfo] = useState<string | null>(null);
  const downloadTake = useCallback(async (take: Take) => {
    const local = onlyHere(take);
    const url = serverUrlOf(take) ?? (local ? take.url : null);
    if (!url) {
      setDownloadInfo('Take ist noch nicht auf dem Server – kurz warten.');
      return;
    }
    setDownloadInfo(local ? `${take.name} liegt nicht auf dem Server – speichere die Kopie aus diesem Fenster …` : `Lade ${take.name} vom Server …`);
    try {
      const result = await downloadRecording(url, take.name, exportFormat, browserRecordingDownloadDeps(async (data) => {
        if (!audioContext) throw new Error('kein Audio-Kontext');
        return audioContext.decodeAudioData(data);
      }, local));
      setDownloadInfo(result === 'cancelled' ? 'Speichern abgebrochen.' : `Gespeichert: ${exportFileName(take.name, exportFormat)}`);
    } catch (e) {
      setDownloadInfo(`Download fehlgeschlagen: ${(e as Error).message}`);
    }
  }, [serverUrlOf, onlyHere, audioContext, exportFormat]);

  // MOA-Kommandos: Aufnahme starten/stoppen.
  useEffect(() => {
    const onStart = () => { void startRecording(); };
    const onStop = () => handleStop();
    window.addEventListener('monk:recorder-start', onStart);
    window.addEventListener('monk:recorder-stop', onStop);
    return () => {
      window.removeEventListener('monk:recorder-start', onStart);
      window.removeEventListener('monk:recorder-stop', onStop);
    };
  }, [startRecording, handleStop]);

  const locked = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const bigOpen = useBigView().current === 'record';
  // Großansicht: eine Zeile für alle Rückmeldungen, die jüngste gewinnt.
  const [bigInfo, setBigInfo] = useState<string | null>(null);
  useEffect(() => setBigInfo(compInfo), [compInfo]);
  useEffect(() => setBigInfo(retroInfo), [retroInfo]);
  useEffect(() => setBigInfo(stemInfo), [stemInfo]);
  const toggleRecording = isRecording || countIn.counting ? handleStop : () => { void startRecording(); };
  const playTake = (url: string) => { void audioEngine.previewSample('channel5', undefined, url); };

  return (
    <div className="am-rackrow am-rec" style={locked ? { opacity: 0.5, filter: 'grayscale(1)' } : undefined}>

      {bigOpen && (
        <RecorderBigView sources={INPUT_SOURCES} source={inputSource} onSource={setInputSource}
          recording={isRecording} counting={countIn.counting} count={countIn.count} time={formatTime(recordTime)} onRecord={toggleRecording}
          countIn={countIn.bars} onCountIn={countIn.setBars} punch={lanes.punch} onPunch={() => updatePunch({ enabled: !lanes.punch.enabled })}
          onRetro={takeRetro} stems={stemArmed} onStems={toggleStemCapture} takes={takes} onPlayTake={playTake}
          info={countIn.hint ?? bigInfo} scope={<RecScope recording={isRecording} />} meters={<RecMeters />} disabled={locked} isHolder={isHolder} />
      )}

      <AmCard title="Eingang" style={{ width: 170 }}>
        <select
          className="am-sel"
          aria-label="Aufnahmequelle"
          value={inputSource}
          disabled={locked}
          onChange={(e) => { if (!locked) setInputSource(e.target.value); }}
        >
          {INPUT_SOURCES.map((src) => <option key={src} value={src}>{src}</option>)}
        </select>
        <span className="am-hint">{inputSource === 'MASTER_OUT' ? 'Main-Ausgang' : 'Mikrofon/Line-Eingang'}</span>
      </AmCard>

      <AmCard title="Aufnahme" style={{ width: 176 }}>
        <div className="am-recrow">
          <button type="button"
            className={`am-recb ${isRecording || countIn.counting ? 'am-on' : ''}`}
            onClick={toggleRecording}
            disabled={locked && !isRecording}
            aria-label={isRecording ? 'Aufnahme stoppen' : 'Aufnahme starten'}
            title={isRecording ? 'Aufnahme stoppen' : 'Aufnahme starten'}
          ><i /></button>
          <div>
            <div className={`am-big ${isRecording ? 'am-recl' : ''}`}>{formatTime(recordTime)}</div>
            <span className="am-hint">{isRecording ? '● REC' : countIn.counting ? 'Vorzähler …' : 'bereit'}</span>
          </div>
        </div>
        <CountInControl bars={countIn.bars} onChange={countIn.setBars} count={countIn.count} counting={countIn.counting} hint={countIn.hint} disabled={locked || isRecording} />
      </AmCard>

      <AmCard title="Wellenform" style={{ flex: 1, minWidth: 240 }}>
        <RecScope recording={isRecording} />
      </AmCard>

      <AmCard title="Takes" style={{ width: 300 }} right={<span className="am-vb">{takes.length}</span>}>
        <div className="am-recl-list">
          {takes.length === 0 && <span className="am-hint">Noch keine Aufnahme.</span>}
          {takes.map((take) => (
            <div
              key={take.id}
              role="button"
              tabIndex={0}
              className="am-rectk"
              onClick={(e) => openAudioActionMenu(sampleToContent(takeToSample(take), 'recording'), e.currentTarget)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openAudioActionMenu(sampleToContent(takeToSample(take), 'recording'), e.currentTarget as HTMLElement);
                }
              }}
            >
              <button type="button" className="am-tg"
                onClick={(e) => { e.stopPropagation(); if (take.url) playTake(take.url); }}
                title="Take anhören" aria-label={`Take anhören: ${take.name}`} disabled={!take.url}
              >▶</button>
              <span className="am-rectn"><b>{take.name}</b><em className="am-mono">{take.duration} · {take.size} · {take.date}</em></span>
              <button type="button" className="am-tg"
                onClick={(e) => { e.stopPropagation(); void downloadTake(take); }}
                disabled={!serverUrlOf(take) && !onlyHere(take)}
                title={serverUrlOf(take) ? 'Als WAV herunterladen (vom Server, Speicherort wählst du)' : onlyHere(take) ? 'NICHT auf dem Server gespeichert – jetzt als Datei sichern, sonst nach dem Neuladen weg' : 'Noch nicht auf dem Server'}
                aria-label={`Als WAV herunterladen: ${take.name}`}
              >⤓</button>
              <button type="button" className="am-tg"
                onClick={(e) => { e.stopPropagation(); openAudioActionMenu(sampleToContent(takeToSample(take), 'recording'), e.currentTarget); }}
                title="Aktionen für diesen Take öffnen (Export, Bibliothek, Kanal)" aria-label={`Aktionen: ${take.name}`}
              >⋮</button>
            </div>
          ))}
        </div>
      </AmCard>

 <AmCard title="Punch · Lanes" style={{ width: 300 }}>
        <label className="am-recfmt">
          <span className="am-lbl">Punch</span>
          <input type="checkbox" checked={lanes.punch.enabled} disabled={!isHolder || isRecording}
            onChange={(e) => updatePunch({ enabled: e.target.checked })}
            aria-label="Punch-in/Punch-out aktiv" />
          <input type="number" className="am-vb" min={1} value={lanes.punch.inBar} disabled={!isHolder || isRecording}
            onChange={(e) => updatePunch({ inBar: Number(e.target.value) })} aria-label="Punch-in Takt" style={{ width: 48 }} />
          <input type="number" className="am-vb" min={2} value={lanes.punch.outBar} disabled={!isHolder || isRecording}
            onChange={(e) => updatePunch({ outBar: Number(e.target.value) })} aria-label="Punch-out Takt" style={{ width: 48 }} />
        </label>
        {lanes.lanes.length > 0 && (
          <label className="am-recfmt">
            <input type="checkbox" checked={compByBeat} onChange={(e) => setCompByBeat(e.target.checked)} />
            <span className="am-lbl">Comp je Schlag wählen</span>
          </label>
        )}
        {lanes.lanes.map((lane) => (
          <div key={lane.id} role="group" aria-label={`Lane Takt ${lane.inBar}–${lane.outBar - 1}`}>
            <div className="am-recfmt">
              <span className="am-lbl">Takt {lane.inBar}–{lane.outBar - 1} · {lane.takes.length} {lane.takes.length === 1 ? 'Take' : 'Takes'}{lane.tempo ? ` · ${lane.tempo.map((t) => Math.round(t.bpm * 10) / 10).join('/')} BPM` : ''}</span>
              <button type="button" className="am-btn" disabled={!isHolder || compBusy} onClick={() => { void renderLaneComp(lane); }}>Comp rendern</button>
            </div>
            <TakeLaneRows lane={lane} disabled={!isHolder} loadWave={loadTakeWave} byBeat={compByBeat}
              {...laneGrid(lane, tempoOfLane(lane))}
              urlOf={(t) => getSampleById(t.sampleId)?.url}
              onPick={(bar, takeId, beat) => pickComp(lane.id, bar, takeId, beat)} />
          </div>
        ))}
        {compInfo && <span className="am-hint" role="status">{compInfo}</span>}
      </AmCard>

      <AmCard title="Format · Export" style={{ width: 220 }}>
        <span className="am-recfmt">
          <span className="am-lbl">Aufnahme</span><span className="am-vb">{recordFormat}</span>
        </span>
        <span className="am-recfmt">
          <span className="am-lbl">Bounce</span><span className="am-vb">WAV · {Math.round((audioContext?.sampleRate ?? 48000) / 100) / 10} kHz</span>
        </span>
        <label className="am-recfmt">
          <span className="am-lbl">Download</span>
          <select
            className="am-vb"
            value={exportFormat}
            disabled={locked}
            onChange={(e) => { if (isRecordExportFormat(e.target.value)) setExportFormat(e.target.value); }}
            aria-label="Exportformat für Take-Downloads, Bounce und Stems"
            title="16/24 Bit mit TPDF-Dither, 32 Bit Float bitgleich, FLAC serverseitig (24 Bit)"
          >
            {RECORD_EXPORT_FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
        </label>
        <button
          type="button"
          className="am-btn am-pri"
          onClick={() => { void bounceThroughChain(); }}
          disabled={bounceBusy}
          title="Kanal 1 offline durch die 16 Plugins in Kettenreihenfolge rendern (Quellen → Mixer → Nachbearbeitung → Recorder → Ausgang)"
        >
          {bounceBusy ? 'BOUNCE LÄUFT …' : 'BOUNCE DURCH DIE KETTE'}
        </button>
        <span className="am-hint">{bounceInfo ?? 'Quelle: Kanal 1 des Mixers.'}</span>
        <button
          type="button"
          className="am-btn"
          onClick={takeRetro}
          disabled={!isHolder}
          title="Letzte 60 s des Main-Ausgangs aus dem Capture-Ring als Take übernehmen (nur Halter, bitgleich)"
        >
          Letzte 60 s übernehmen
        </button>
        {retroInfo && <span className="am-hint" role="status">{retroInfo}</span>}
        <button
          type="button"
          className="am-btn"
          onClick={toggleStemCapture}
          disabled={!isHolder}
          aria-pressed={stemArmed}
          title="Alle 8 Quellkanäle nach dem Kanalzug getrennt und samplegenau aufnehmen, auch später einsetzende; stille Kanäle kommen nicht ins Paket (nur Halter)"
        >
          {stemArmed ? 'Stem-Aufnahme stoppen' : 'Stem-Aufnahme starten'}
        </button>
        <button
          type="button"
          className="am-btn"
          onClick={() => { void exportStems(false); }}
          disabled={!isHolder || !stemPkg || stemArmed || stemBusy}
          title="Stem-Paket (Audio je Kanal im gewählten Format + MIDI + JSON mit Tempo-Map) herunterladen"
        >
          Stems exportieren
        </button>
        <button
          type="button"
          className="am-btn"
          onClick={() => { void exportStems(true); }}
          disabled={!isHolder || !stemPkg || stemArmed || stemBusy}
          title="Dasselbe Stem-Paket als eine ZIP-Datei herunterladen"
        >
          Stems als ZIP
        </button>
        {stemInfo && <span className="am-hint" role="status">{stemInfo}</span>}
        {downloadInfo && <span className="am-hint" role="status">{downloadInfo}</span>}
      </AmCard>

      <AmCard className="am-pegel">
        <RecMeters />
      </AmCard>
    </div>
  );
});
