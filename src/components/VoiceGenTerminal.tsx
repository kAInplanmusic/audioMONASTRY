import React, { useState, useRef, useEffect } from 'react';
import { useSamples } from '../context/SampleContext';
import { usePluginState } from '../hooks/usePluginState';
import { useAudioAI } from '../hooks/useAudioAI';
import { VoiceMidiRecorder } from '../core/voice/voiceMidiTake';
import { buildRetroMidi } from '../core/capture/retroMidi';
import { pluginAudioChannels } from '../core/audio/pluginChannelMap';
import { readProjectTempoMap, readProjectTimeSignature } from '../core/session/projectTimeSignature';
import { audioEngine } from '../utils/audioEngine';
import { useAudio } from '../context/AudioContext';
import { requestUserMedia } from '../utils/mediaDevices';
import { webRTCManager } from '../utils/WebRTCManager';
import { mergeKnown, readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { AmCard, AmSeg, AmToggle } from './am/amUi';
import { AiRoleBadge, useAiFunctionAvailability } from '../hooks/useAiRoleStatus';
import { CountInControl, useCountIn } from './am/CountIn';
import { markRecordingActive } from '../utils/analysisThrottle';
import { friendlyAiError } from '../utils/friendlyAiError';

const STYLE_OPTIONS = [['SPOKEN', 'Spoken'], ['CHANT', 'Chant'], ['SINGING', 'Singing']] as const;

export const VoiceGenTerminal = React.memo(function VoiceGenTerminal({ enabled = true }: { enabled?: boolean }) {
  const aiAvail = useAiFunctionAvailability('voice');
  const { addSample } = useSamples();
  const { generateVoice } = useAudioAI();
  const { lockStatus } = usePluginState('voice', 'PRO');
  // Beständige Plugins: Einstiegsstand = letzter Prompt/Stil/Stimme/Modus.
  const [saved] = useState(() => mergeKnown({ prompt: 'Dark warehouse techno vocals saying "Are you ready to lose control"', style: 'SPOKEN', voice: 'FEMALE_ROBOTIC', ttsMode: 'AI' }, readPluginSettings('voice')));
  const [prompt, setPrompt] = useState(saved.prompt);

  const [style, setStyle] = useState(saved.style); // SPOKEN, CHANT, SINGING
  const [voice, setVoice] = useState(saved.voice);
  const [isGenerating, setIsGenerating] = useState(false);
  const [hasResult, setHasResult] = useState(false);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ttsMode, setTtsMode] = useState<'AI' | 'SPEECH'>(saved.ttsMode === 'SPEECH' ? 'SPEECH' : 'AI');
  // TODO 2.6 I2: Vorzähler-Einstellung im Session-Plugin-Stand.
  const countIn = useCountIn((readPluginSettings('voice') as { countInBars?: unknown } | null)?.countInBars);
  useEffect(() => {
    writePluginSettings('voice', { prompt, style, voice, ttsMode, countInBars: countIn.bars });
  }, [prompt, style, voice, ttsMode, countIn.bars]);
  useLivePluginSettings('voice', (raw) => {
    countIn.setBars((raw as { countInBars?: unknown } | null)?.countInBars);
    const next = mergeKnown({ prompt, style, voice, ttsMode: ttsMode as string }, raw);
    setPrompt(next.prompt); setStyle(next.style); setVoice(next.voice);
    setTtsMode(next.ttsMode === 'SPEECH' ? 'SPEECH' : 'AI');
  });
  const [isRecordingMidi, setIsRecordingMidi] = useState(false);
  const [midiHint, setMidiHint] = useState<string | null>(null);
  const midiRecorderRef = useRef<VoiceMidiRecorder | null>(null);
  /** Mikrofonanfrage läuft (kein zweiter Start). */
  const midiPendingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; midiRecorderRef.current?.stop(); midiRecorderRef.current = null; };
  }, []);
  const { audioContext } = useAudio();
  // G6: Stimmaufnahme meldet sich als Aufnahme – Hintergrundanalyse pausiert.
  useEffect(() => (isRecordingMidi ? markRecordingActive() : undefined), [isRecordingMidi]);

  if (!enabled) {
    return (
        <div className="am-hint am-mono">Voice Generator Disabled</div>
    );
  }

  /** Take beenden, Mikrofon freigeben, Noten als MIDI-Datei in die Bibliothek (Server). */
  const finishMidiTake = () => {
    const take = midiRecorderRef.current?.stop() ?? null;
    midiRecorderRef.current = null;
    setIsRecordingMidi(false);
    if (!take) return;
    const { smf, notes } = buildRetroMidi({
      events: take.events,
      window: { startSec: take.startSec, endSec: take.endSec, startBar: null },
      bpm: audioEngine.getBpm(),
      timeSignature: readProjectTimeSignature(),
      tempoMap: readProjectTempoMap(),
      transportStartSec: audioEngine.transportStartSeconds,
    });
    if (notes === 0) { setMidiHint('Kein Ton erkannt – nichts gespeichert'); return; }
    const stamp = Date.now();
    addSample({
      id: `voice-midi-${stamp}`,
      name: `Voice_${stamp}.mid`,
      category: 'mids',
      type: 'Recording (MIDI)',
      url: URL.createObjectURL(new Blob([smf as BlobPart], { type: 'audio/midi' })),
      description: 'Gesungene Töne aus VOICE→MIDI',
      parameters: {},
    });
    setMidiHint(`${notes} Noten in der Bibliothek`);
  };

  const startRecordingForMIDI = async () => {
    // TODO 2.6 I2: Stopp während des Vorzählens → abbrechen, nichts aufnehmen.
    if (countIn.counting) { countIn.cancel(); midiRecorderRef.current?.stop(); midiRecorderRef.current = null; return; }
    if (isRecordingMidi) { finishMidiTake(); return; }
    if (midiPendingRef.current || (lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId)) return;
    // Kontext des V2-Sinks: in seiner Zeit kommt die Eins des Vorzählers.
    const ctx = audioEngine.v2LiveSink.getAudioContext() ?? audioContext;
    if (!ctx) { setMidiHint('Audio ist noch nicht gestartet'); return; }
    setMidiHint(null);
    midiPendingRef.current = true;
    let stream: MediaStream;
    try { stream = await requestUserMedia({ audio: true }); }
    catch { setMidiHint('Kein Zugriff auf das Mikrofon'); return; }
    finally { midiPendingRef.current = false; }
    if (!mountedRef.current) { stream.getTracks().forEach((t) => t.stop()); return; }
    let recorder: VoiceMidiRecorder;
    try { recorder = midiRecorderRef.current = new VoiceMidiRecorder(ctx, stream); }
    catch { stream.getTracks().forEach((t) => t.stop()); setMidiHint('Dieser Browser kann das Mikrofon hier nicht auswerten'); return; }
    const channel = pluginAudioChannels('voice')[0];

    // Start sofort (Vorzähler aus) oder auf der Eins nach dem Vorzähler.
    countIn.run((start) => {
      setIsRecordingMidi(true);
      recorder.start(channel, start.timeSec, (velocity) => audioEngine.triggerEvent(channel, velocity));
    }, () => { recorder.stop(); midiRecorderRef.current = null; });
  };


  const generate = async () => {
    if (lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId) return;
    setIsGenerating(true);
    setHasResult(false);
    setResultUrl(null);
    setError(null);

    try {
      const result = await generateVoice(prompt, voice, style);
      setTtsMode(result.url ? 'AI' : 'SPEECH');
      setHasResult(true);
      // Nur echtes Audio kommt in die Bibliothek; Web-Speech spricht direkt und hat keine Datei.
      if (result.url) {
        setResultUrl(result.url);
        addSample({
          id: `vocal-${Date.now()}`,
          name: `Vocal_${voice}_${Date.now()}`,
          category: 'mids',
          type: 'Voice',
          url: result.url,
          description: `Generated vocal: "${prompt}"`,
          tags: ['Vocal', 'AI'],
          parameters: {},
        });
      }
    } catch (e) {
      setError(friendlyAiError(e instanceof Error ? e.message : String(e)));
    } finally {
      setIsGenerating(false);
    }
  };

  const voices = ['FEMALE_ROBOTIC', 'MALE_GRITTY', 'ETHEREAL_CHOIR', 'DISTORTED_DEMON', 'AI_NEWSCASTER'];

  // #12 Fertigstellung: erzeugte Datei abspielen, sonst Web-Speech (offline).
  const playResult = () => {
    if (resultUrl) {
      void new Audio(resultUrl).play().catch(() => { /* Autoplay-Block ignorieren */ });
      return;
    }
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      // Fallback: kurzer hörbarer Test-Oszillator über die AudioEngine.
      audioEngine.triggerEvent('channel6', 0.6);
      setTimeout(() => audioEngine.triggerEvent('channel6', 0.4), 180);
      return;
    }
    const synth = window.speechSynthesis;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(prompt);
    const match = synth.getVoices().find(v => v.lang === voice) || synth.getVoices()[0];
    if (match) utter.voice = match;
    utter.rate = style === 'SINGING' ? 0.7 : style === 'CHANT' ? 0.85 : 0.95;
    utter.pitch = style === 'SINGING' ? 1.2 : 1;
    utter.volume = 1;
    synth.speak(utter);
  };

  const locked = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  // Feste Balken je Text (kein Zufall im Render) für die Ergebnis-Anzeige.
  const bars = Array.from({ length: 28 }, (_, i) => 18 + ((prompt.charCodeAt(i % Math.max(1, prompt.length)) || 64) * (i + 7)) % 70);

  return (
    <div className="am-rackrow am-a-voice" style={locked ? { opacity: 0.5, filter: 'grayscale(1)' } : undefined}>

      <AmCard title="Lyrics / Prompt" style={{ flex: 1.3, minWidth: 360 }}>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={2}
          className="am-libq am-a-ta"
          aria-label="Lyrics / Prompt"
          placeholder="Enter text to synthesize..."
        />
        <div className="am-a-inline">
          <select className="am-sel" aria-label="Voice Model" value={voice} onChange={(e) => setVoice(e.target.value)}>
            {voices.map(v => <option key={v} value={v}>{v.replace('_', ' ')}</option>)}
          </select>
          <AmSeg label="Delivery Style" value={style} options={STYLE_OPTIONS} onChange={setStyle} />
          <AmToggle on={isRecordingMidi || countIn.counting} onClick={() => void startRecordingForMIDI()} kind="m" title="Gesungene Töne aufnehmen: löst voiceMONK aus und legt eine MIDI-Datei in die Bibliothek">
            {isRecordingMidi || countIn.counting ? 'STOP REC' : 'VOICE→MIDI'}
          </AmToggle>
          <CountInControl bars={countIn.bars} onChange={countIn.setBars} count={countIn.count} counting={countIn.counting} hint={countIn.hint} disabled={locked || isRecordingMidi} />
          {midiHint && <span className="am-hint am-mono" role="status">{midiHint}</span>}
          <button type="button" className="am-btn am-pri" onClick={generate} disabled={isGenerating || aiAvail.disabled}
            title={aiAvail.reason ?? undefined}>
            {isGenerating ? 'SYNTHESIZING …' : 'GENERATE VOCAL'}
          </button>
          <AiRoleBadge availability={aiAvail} />
        </div>
      </AmCard>

      <AmCard title="Take" style={{ width: 320 }} right={ttsMode === 'SPEECH' && hasResult ? <span className="am-vb am-a-ok">WEB SPEECH OFFLINE</span> : null}>
        <div className={`am-a-wave ${isGenerating ? 'am-a-busy' : ''}`} aria-label={isGenerating ? 'Running TTS Model' : hasResult ? 'Ergebnis' : 'Ready to synthesize'}>
          {hasResult || isGenerating
            ? bars.map((h, i) => <i key={i} style={{ height: `${h}%`, animationDelay: `${(i % 10) * 0.08}s` }} />)
            : <span className="am-hint">Ready to synthesize</span>}
        </div>
        <div className="am-a-inline">
          <button type="button" className="am-tg am-on" onClick={playResult} disabled={!hasResult} aria-label="Take abspielen">▶</button>
          <div className="am-a-ell">
            <b>{hasResult ? 'Letzter Take' : 'Noch kein Take'}</b>
            <div className={`am-a-ell ${error ? 'am-a-err' : 'am-hint'}`} aria-live="polite" title={error ?? undefined}>
              {error ?? `${style} • ${voice} · ${hasResult && !resultUrl ? 'nur Browser-Stimme, keine Datei' : '→ biblioMONK'}`}
            </div>
          </div>
        </div>
      </AmCard>
    </div>
  );
});
