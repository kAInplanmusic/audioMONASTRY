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
import { markRecordingActive } from '../utils/analysisThrottle';
import { openAudioActionMenu } from './AudioActionMenuHost';
import { sampleToContent } from '../core/audio/audioContent';
import { webRTCManager } from '../utils/WebRTCManager';
import { mergeKnown, readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { AmCard, AmMeter } from './am/amUi';
import { CountInControl, useCountIn } from './am/CountIn';
import { useMainLevel } from '../core/audio/mainLevel';
import { bounceThroughPluginChain } from '../audio/pluginChainBounce';
import { sessionBounceSnapshots } from '../plugins/bounceSettings';
import { useModuleState } from '../context/ModuleStateContext';
import { encodeWav, encodeWavFromChannels } from '../utils/wavEncode';
import { buildRetroTake, countInTrimFrames, retroTakeWav, RETRO_TAKE_SECONDS, trimLeadingFrames } from '../core/capture/retroTake';
import {
  browserRecordingDownloadDeps,
  DEFAULT_RECORD_EXPORT_FORMAT,
  downloadRecording,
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
const readCountIn = (raw: unknown): unknown => (raw && typeof raw === 'object' ? (raw as { countInBars?: unknown }).countInBars : 0);
const readExportFormat = (raw: unknown): RecordExportFormat => {
  const f = mergeKnown(RECORD_DEFAULTS, raw).exportFormat;
  return isRecordExportFormat(f) ? f : DEFAULT_RECORD_EXPORT_FORMAT;
};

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
  const main = useMainLevel();
  return (
    <div className="am-recvm" aria-label="Main-Pegel">
      <AmMeter level={main.level} peak={main.peak} />
      <AmMeter level={main.level} peak={main.peak} />
    </div>
  );
});

/**
 * Laufende Wellenform des Main-Ausgangs (Spitzenwert je UI-Takt, ~60 ms) –
 * liest den gemeinsamen Main-Pegel-Abgriff, berührt den Audio-Pfad nicht.
 */
const RecScope = React.memo(function RecScope({ recording }: { recording: boolean }) {
  const main = useMainLevel();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const hist = useRef<number[]>([]);
  const color = useRef<string | null>(null);
  useEffect(() => {
    const h = hist.current;
    h.push(main.raw);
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
  }, [main, recording]);
  return <canvas ref={ref} className="am-cv am-recscope" aria-label="Wellenform des Main-Ausgangs" />;
});

export const RecorderTerminal = React.memo(function RecorderTerminal() {
  const { addSample, getSampleById } = useSamples();
  const { audioContext } = useAudio();
  const { moduleStates } = useModuleState();
  const { lockStatus } = usePluginState('record', 'PRO');
  const [isRecording, setIsRecording] = useState(false);
  const [recordTime, setRecordTime] = useState(0);
  const [takes, setTakes] = useState<Take[]>([
    { id: 1, name: 'Main_Mix_Take_01.wav', duration: '03:45', size: '38 MB', date: '2026-07-18' }
  ]);
  // Beständige Plugins: gewählte Aufnahmequelle bleibt für den nächsten Halter
  // (Aufnahmen selbst sind Audiodaten und gehen in die Bibliothek).
  const [inputSource, setInputSource] = useState(() => mergeKnown(RECORD_DEFAULTS, readPluginSettings('record')).inputSource);
  const [exportFormat, setExportFormat] = useState<RecordExportFormat>(() => readExportFormat(readPluginSettings('record')));
  // TODO 2.6 I2: Vorzähler-Einstellung im Session-Plugin-Stand.
  const countIn = useCountIn(readCountIn(readPluginSettings('record')));
  useEffect(() => {
    writePluginSettings('record', { inputSource, exportFormat, countInBars: countIn.bars });
  }, [inputSource, exportFormat, countIn.bars]);
  useLivePluginSettings('record', (raw) => {
    setInputSource(mergeKnown(RECORD_DEFAULTS, raw).inputSource);
    setExportFormat(readExportFormat(raw));
    countIn.setBars(readCountIn(raw));
  });
  const [bounceBusy, setBounceBusy] = useState(false);
  const [bounceInfo, setBounceInfo] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const masterDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  /** I2: Startframe des Recorders (vor der Eins) und gemeldete Eins. */
  const preRollRef = useRef<{ startFrame: number | null; downbeatFrame: number | null; discard: boolean } | null>(null);
  const [retroInfo, setRetroInfo] = useState<string | null>(null);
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

  /** Stream-Ressourcen freigeben, wenn der Vorzähler abbricht (nichts aufgenommen). */
  const releasePending = useCallback(() => {
    const rec = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (preRollRef.current) preRollRef.current.discard = true;
    if (rec && rec.state !== 'inactive') { try { rec.stop(); } catch { /* schon gestoppt */ } }
    if (rec && masterDestRef.current === null) rec.stream.getTracks().forEach((t) => t.stop());
    if (masterDestRef.current) {
      audioEngine.disconnectMasterStreamDestination(masterDestRef.current);
      masterDestRef.current = null;
    }
  }, []);

  const startRecording = useCallback(async () => {
    if (lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId) return;
    if (countIn.counting) return;

    try {
      let stream: MediaStream;

      if (audioContext && inputSource === 'MASTER_OUT') {
        // Record from the master audio output via AudioContext
        // Verwende MasterStreamTap (V2-Live-Sink) statt isolierter createMediaStreamDestination,
        // da sonst nichts mit der Destination verbunden ist und Stille aufgenommen wird.
        const dest = audioEngine.createMasterStreamDestination();
        if (!dest) {
          throw new Error('Master-Stream-Destination konnte nicht erstellt werden (kein AudioContext/V2-Sink).');
        }
        masterDestRef.current = dest;
        stream = dest.stream;
      } else {
        // Fallback: record from microphone input
        stream = await requestUserMedia({ audio: true });
      }

            // Task 13: Bevorzugung eines verlustfreien Formats, falls verfügbar.
      const preferred = ['audio/wav', 'audio/webm;codecs=pcm', 'audio/webm;codecs=opus']
        .find(t => MediaRecorder.isTypeSupported(t)) ?? '';
      const recorder = new MediaRecorder(stream, { mimeType: preferred });
      chunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      const preRoll = { startFrame: null as number | null, downbeatFrame: null as number | null, discard: false };
      preRollRef.current = preRoll;
      recorder.onstop = () => { void finishTake(); };
      const finishTake = async () => {
        if (preRoll.discard) return;
        let blob = new Blob(chunksRef.current, { type: 'audio/webm' });
        let ext = 'webm';
        // I2: Take auf die gemeldete Eins kürzen (dekodiert, als 32-Bit-Float-WAV,
        // damit das Kürzen keinen weiteren Verlust hinzufügt).
        if (audioContext && preRoll.startFrame !== null && preRoll.downbeatFrame !== null) {
          try {
            const buf = await audioContext.decodeAudioData(await blob.arrayBuffer());
            const trim = countInTrimFrames(preRoll.downbeatFrame, preRoll.startFrame, audioContext.sampleRate, buf.sampleRate);
            const chs = Array.from({ length: Math.min(2, buf.numberOfChannels) }, (_, i) => buf.getChannelData(i));
            blob = encodeWav(trimLeadingFrames(chs, trim), buf.sampleRate, { format: 'float32' });
            ext = 'wav';
          } catch (e) {
            console.warn('[record] Count-in-Trimmung nicht möglich – Take ungekürzt.', e);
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
      };

      mediaRecorderRef.current = recorder;
      // TODO 2.6 I2: Start sofort (Vorzähler aus) oder auf der Eins nach dem
      // Vorzähler – gemeldet vom Audio-Thread, kein Timer.
      // I2 frame-genau: mit Vorzähler läuft der Recorder schon vorher; nach dem
      // Stopp wird auf den gemeldeten Frame der Eins gekürzt.
      if (countIn.bars > 0 && audioContext) {
        recorder.start(100);
        preRoll.startFrame = Math.round(audioContext.currentTime * audioContext.sampleRate);
      }
      countIn.run((start) => {
        if (mediaRecorderRef.current !== recorder) return;
        if (recorder.state === 'inactive') recorder.start(100); // Collect data every 100ms
        preRoll.downbeatFrame = start.frame;
        setIsRecording(true);
      }, releasePending);
    } catch (err) {
      console.error('Failed to start recording:', err);
    }
// eslint-disable-next-line react-hooks/exhaustive-deps -- bewusst beibehalten (Runde 3, Hook-Deps werden separat auditiert)
  }, [audioContext, inputSource, lockStatus, takes.length, recordTime, addSample, countIn.run, countIn.counting, countIn.bars, releasePending]);

  const handleStop = useCallback(() => {
    // TODO 2.6 I2: Stopp während des Vorzählens → abbrechen, nichts aufnehmen.
    if (countIn.counting) {
      countIn.cancel();
      if (preRollRef.current) preRollRef.current.discard = true;
      releasePending();
      return;
    }
    if (isRecording && mediaRecorderRef.current) {
      mediaRecorderRef.current.stop();
      setIsRecording(false);
      // Master-Stream-Destination sauber trennen
      if (masterDestRef.current) {
        audioEngine.disconnectMasterStreamDestination(masterDestRef.current);
        masterDestRef.current = null;
      }
    }
  }, [isRecording, countIn, releasePending]);

  /**
   * Bounce durch die Signalkette: Das auf Kanal 1 geladene Lied läuft offline
   * durch die 16 Adapter in Kettenreihenfolge (Quellen → Mixer → Nachbearbeitung
   * → Recorder → Ausgang) und kommt als WAV in die Takes. Damit ist die Kette
   * hörbar, bevor sie im Live-Pfad hängt – und der Live-Umzug ist danach ein
   * Umzug derselben Ordnung, kein Blindflug.
   */
  const bounceThroughChain = useCallback(async () => {
    if (bounceBusy) return;
    const url = audioEngine.getTrackSampleUrl('channel1');
    if (!url) {
      setBounceInfo('Kein Lied auf Kanal 1 – erst im Mixer laden.');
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
      const blob = encodeWavFromChannels(result.output, result.sampleRate);
      const stamp = Date.now();
      const newTake: Take = {
        id: stamp,
        name: `Chain_Bounce_${new Date().toISOString().replace(/[:.]/g, '-')}.wav`,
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
      setBounceInfo(`Fertig: ${result.renderedFrames} Frames durch ${result.order.length} Plugins.`);
    } catch (e) {
      setBounceInfo(`Bounce fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      setBounceBusy(false);
    }
  }, [audioContext, bounceBusy, addSample, moduleStates]);

  /**
   * J3: „Letzte 60 s übernehmen" – nur der Halter. PCM direkt aus dem
   * Capture-Ring, als 32-Bit-Float-WAV (bitgleich) in Takes und Bibliothek
   * (Server); der Download wählt danach das Format.
   */
  const isHolder = lockStatus.active && lockStatus.lockedBy === webRTCManager.userId;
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
    setRetroInfo(take.complete ? `Übernommen: ${take.frames} Frames.` : `Ring noch nicht voll: ${take.frames} Frames übernommen.`);
  }, [isHolder, addSample]);

  /** Server-Adresse eines Takes (nach dem Upload in die Bibliothek), sonst null. */
  const serverUrlOf = useCallback((take: Take): string | null => {
    const url = take.sampleId ? getSampleById(take.sampleId)?.url : undefined;
    return isServerAudioUrl(url) ? url : null;
  }, [getSampleById]);

  /**
   * STORE-P1-001: Take als WAV herunterladen – ausdrückliche Nutzeraktion,
   * Audio direkt vom Server, nichts bleibt im Browser liegen.
   */
  const [downloadInfo, setDownloadInfo] = useState<string | null>(null);
  const downloadTake = useCallback(async (take: Take) => {
    const url = serverUrlOf(take);
    if (!url) {
      setDownloadInfo('Take ist noch nicht auf dem Server – kurz warten.');
      return;
    }
    setDownloadInfo(`Lade ${take.name} vom Server …`);
    try {
      const result = await downloadRecording(url, take.name, exportFormat, browserRecordingDownloadDeps(async (data) => {
        if (!audioContext) throw new Error('kein Audio-Kontext');
        return audioContext.decodeAudioData(data);
      }));
      setDownloadInfo(result === 'cancelled' ? 'Speichern abgebrochen.' : `Gespeichert: ${exportFileName(take.name, exportFormat)}`);
    } catch (e) {
      setDownloadInfo(`Download fehlgeschlagen: ${(e as Error).message}`);
    }
  }, [serverUrlOf, audioContext, exportFormat]);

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

  return (
    <div className="am-rackrow am-rec" style={locked ? { opacity: 0.5, filter: 'grayscale(1)' } : undefined}>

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
            onClick={isRecording || countIn.counting ? handleStop : () => { void startRecording(); }}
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
                onClick={(e) => { e.stopPropagation(); if (take.url) audioEngine.previewSample('channel5', undefined, take.url); }}
                title="Take anhören" aria-label={`Take anhören: ${take.name}`} disabled={!take.url}
              >▶</button>
              <span className="am-rectn"><b>{take.name}</b><em className="am-mono">{take.duration} · {take.size} · {take.date}</em></span>
              <button type="button" className="am-tg"
                onClick={(e) => { e.stopPropagation(); void downloadTake(take); }}
                disabled={!serverUrlOf(take)}
                title={serverUrlOf(take) ? 'Als WAV herunterladen (vom Server, Speicherort wählst du)' : 'Noch nicht auf dem Server'}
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
            aria-label="Exportformat für Take-Downloads"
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
        {downloadInfo && <span className="am-hint" role="status">{downloadInfo}</span>}
      </AmCard>

      <AmCard className="am-pegel">
        <RecMeters />
      </AmCard>
    </div>
  );
});
