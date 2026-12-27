import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePluginState } from '../hooks/usePluginState';
import { useSamples } from '../context/SampleContext';
import { audioEngine } from '../utils/audioEngine';
import { controlBus } from '../core/events/ControlBus';
import { APPLY_PATTERNS_EVENT } from '../core/audio/sequencerPatternApply';
import { generateRhythmicPattern } from '../utils/aiRhythmGenerator';
import { random } from '../utils/random';
import { friendlyAiError } from '../utils/friendlyAiError';
import { isPluginSettingsHolder, mergeKnown, readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { webRTCManager } from '../utils/WebRTCManager';
import { NO_AI_TAG, type AudioSample } from '../data/samples';
import { AmCard, AmSeg } from './am/amUi';
import { AiRoleBadge, useAiFunctionAvailability } from '../hooks/useAiRoleStatus';

type GeneratorKind = 'beat' | 'bass' | 'atmosphere' | 'oneshot';

const KIND_LABEL: Record<GeneratorKind, string> = {
  beat: 'BEAT / RHYTHMUS',
  bass: 'BASS-SOUND',
  atmosphere: 'ATMOSPHÄRE',
  oneshot: 'ONE-SHOT',
};

const KIND_OPTIONS: readonly (readonly [GeneratorKind, string])[] = [
  ['beat', 'Beat'],
  ['bass', 'Bass'],
  ['atmosphere', 'Atmo'],
  ['oneshot', 'One-Shot'],
];

const KINDS = KIND_OPTIONS.map(([k]) => k);

/** Mini-Wellenform aus den Syntheseparametern (Oszillator × Abklingen). */
function wavePath(p: AudioSample['parameters'], w = 120, h = 32): string {
  const cycles = Math.max(2, Math.min(28, (p.frequency ?? 200) / 30));
  const decay = Math.max(0.05, p.decay ?? 0.4);
  const osc = p.oscillatorType ?? 'sine';
  const mid = h / 2;
  const pts: string[] = [];
  for (let i = 0; i <= 160; i += 1) {
    const t = i / 160;
    const ph = (t * cycles) % 1;
    const s = osc === 'sawtooth' ? 2 * ph - 1 : osc === 'triangle' ? 1 - 4 * Math.abs(ph - 0.5) : osc === 'square' ? (ph < 0.5 ? 1 : -1) : Math.sin(ph * 2 * Math.PI);
    const env = Math.exp(-t / (decay * 1.2));
    pts.push(`${i === 0 ? 'M' : 'L'}${(t * w).toFixed(1)} ${(mid - s * env * (mid - 2)).toFixed(1)}`);
  }
  return pts.join(' ');
}

/**
 * soundMONK – KI-/Regel-basierte Klang-Generierung · Rack-Modul
 * ============================================================
 * Vorlage public/uidesign/uiübersichtapp, Zeile 10: Beschreibung + Kategorie +
 * Erzeugen, daneben die Varianten (letzte Ergebnisse) mit Wellenform.
 * Beats gehen über den ControlBus-Kanal `sequencer:apply-patterns` in den
 * Sequencer (Listener: `core/audio/sequencerPatternApply`), alle anderen
 * Ergebnisse landen als AudioSample in der Session-Bibliothek (biblioMONK).
 */
export const SoundTerminal = React.memo(function SoundTerminal() {
  const aiAvail = useAiFunctionAvailability('sound');
  const { lockStatus } = usePluginState('sound', 'PRO');
  const { samples, addSample } = useSamples();
  // Beständige Plugins: Einstiegsstand = letzte Beschreibung/Kategorie.
  const [saved] = useState(() => mergeKnown({ description: '', kind: 'bass' }, readPluginSettings('sound')));
  const [description, setDescription] = useState<string>(saved.description);
  const [kind, setKind] = useState<GeneratorKind>(KINDS.includes(saved.kind as GeneratorKind) ? (saved.kind as GeneratorKind) : 'bass');
  useEffect(() => {
    writePluginSettings('sound', { description, kind });
  }, [description, kind]);
  useLivePluginSettings('sound', (raw) => {
    const next = mergeKnown({ description, kind: kind as string }, raw);
    setDescription(next.description);
    if (KINDS.includes(next.kind as GeneratorKind)) setKind(next.kind as GeneratorKind);
  });
  const [busy, setBusy] = useState<GeneratorKind | null>(null);
  const generating = useRef(false);
  const [log, setLog] = useState<string[]>([]);

  const pushLog = useCallback((line: string) => {
    setLog((prev) => [...prev.slice(-9), line]);
  }, []);

  const synthesizeSample = (k: GeneratorKind, text: string): AudioSample => {
    const id = `sound-${k}-${Date.now().toString(36)}-${random().toString(36).slice(2, 6)}`;
    const base: AudioSample = {
      id,
      name: `${KIND_LABEL[k]} ${new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`,
      category: k === 'bass' ? 'bass' : k === 'atmosphere' ? 'highs' : 'mids',
      type: k === 'bass' ? 'Bass' : k === 'atmosphere' ? 'Pad' : 'Percussion',
      description: text ? `soundMONK ${k}: ${text}` : `soundMONK ${k}-Generator`,
      tags: ['soundmonk', k],
      parameters: {},
    };
    switch (k) {
      case 'bass':
        base.parameters = { frequency: 40 + Math.round(random() * 80), decay: 0.3 + random() * 0.3, oscillatorType: 'sawtooth' };
        break;
      case 'atmosphere':
        base.parameters = { frequency: 110 + Math.round(random() * 220), decay: 1.2 + random() * 1.8, oscillatorType: 'sine' };
        break;
      case 'oneshot':
        base.parameters = { frequency: 400 + Math.round(random() * 1600), decay: 0.05 + random() * 0.2, oscillatorType: 'triangle' };
        break;
      default:
        break;
    }
    return base;
  };

  const preview = useCallback((sample: AudioSample) => {
    if (sample.url) {
      // KI-Audio direkt zur Hörprobe abspielen (Browser).
      try {
        const audio = new Audio(sample.url);
        audio.volume = 0.9;
        void audio.play().catch(() => { /* Autoplay-Block ignorieren */ });
      } catch { /* Audio-Objekt im Test/Node nicht verfügbar */ }
    } else {
      audioEngine.previewSynthesizedSample(sample.parameters ?? {}, 'channel5');
    }
  }, []);

  const generate = useCallback(async (k: GeneratorKind, requestedDescription = description) => {
    if (generating.current) return;
    generating.current = true;
    setBusy(k);
    const text = requestedDescription.trim();
    try {
      if (k === 'beat') {
        const patterns = generateRhythmicPattern('techno');
        // MONK-2026-11-06-001: nur noch EIN Weg in die Engine – der typisierte
        // ControlBus-Kanal. Der Listener (core/audio/sequencerPatternApply)
        // ruft `audioEngine.loadPatterns(patterns, synthNotes, bpm)`; hier
        // keine zweite Pattern-Anwendung mehr.
        controlBus.emit(APPLY_PATTERNS_EVENT, { patterns, bpm: 128 });
        pushLog(`✓ BEAT erzeugt: 16 Steps × 8 Spuren @ 128 BPM → Sequencer`);
      } else {
        const sample = synthesizeSample(k, text);
        let usedAi = false;
        let podError = false;
        let reason = 'KI-Dienst nicht erreichbar';
        try {
          // soundMONK Server-AI (audiomonastry-ai / MusicGen) zuerst, lokale Synthese als Fallback.
          const resp = await fetch('/api/sound/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: k,
              ...(text ? { prompt: text } : {}),
              durationSeconds: k === 'atmosphere' ? 8 : k === 'bass' ? 3 : 2,
            }),
          });
          if (resp.ok) {
            const blob = await resp.blob();
            if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
              sample.url = URL.createObjectURL(blob);
            }
            usedAi = true;
          } else {
            // Eingeschaltete KI ohne erreichbaren Pod: klarer Fehler statt lokaler Ersatzsynthese (Betreiber 2026-12-26).
            podError = /POD_UNAVAILABLE/.test(await resp.text().catch(() => ''));
            reason = `KI-Dienst meldet HTTP ${resp.status}`;
          }
        } catch {
          // Netzwerk-/Runtime-Fehler → lokale Synthese.
        }

        if (podError) throw new Error(friendlyAiError('POD_UNAVAILABLE'));
        if (!usedAi) {
          // Der Ersatzklang bleibt auch in der Bibliothek als solcher erkennbar.
          sample.name = `${sample.name} (ohne KI)`;
          sample.description = `Ersatzklang ohne KI (${reason}) – ${sample.description}`;
          sample.tags = [...(sample.tags ?? []), NO_AI_TAG];
        }
        addSample(sample);
        preview(sample);
        pushLog(`✓ ${KIND_LABEL[k]} erzeugt → biblioMONK (${sample.name}${usedAi ? ', Server-AI' : `, ohne KI: ${reason}`})`);
      }
    } catch (e) {
      pushLog(`✗ ${KIND_LABEL[k]}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      generating.current = false;
      setBusy(null);
    }
  }, [addSample, description, preview, pushLog]);

  useEffect(() => controlBus.on<{ kind?: unknown; prompt?: unknown }>('monk:sound-generate', (request) => {
    if (!isPluginSettingsHolder('sound') || generating.current) return;
    const target = KINDS.find(option => option === request?.kind) ?? kind;
    const text = typeof request?.prompt === 'string' ? request.prompt.trim() : description;
    setKind(target);
    setDescription(text);
    void generate(target, text);
  }), [description, generate, kind]);

  const variants = useMemo(
    () => samples.filter((s) => s.tags?.includes('soundmonk')).slice(-6).reverse(),
    [samples],
  );
  const locked = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const last = log[log.length - 1];

  return (
    <div className="am-rackrow am-a-sound" style={locked ? { opacity: 0.5, filter: 'grayscale(1)' } : undefined}>

      <AmCard title="Beschreibung" style={{ flex: 1, minWidth: 340 }}>
        <textarea
          className="am-libq am-a-ta"
          rows={2}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          aria-label="Klang beschreiben"
          placeholder="z. B. dunkler, rollender Sub-Bass mit kurzem Attack …"
        />
        <div className="am-a-inline">
          <AmSeg<GeneratorKind> label="Kategorie" value={kind} options={KIND_OPTIONS} onChange={setKind} disabled={busy !== null} />
          <button type="button" className="am-btn am-pri" onClick={() => void generate(kind)} disabled={busy !== null || aiAvail.disabled}
            title={aiAvail.reason ?? undefined}>
            {busy ? 'Erzeuge …' : 'Erzeugen'}
          </button>
          <AiRoleBadge availability={aiAvail} />
          <span className="am-hint">{kind === 'beat' ? '→ Sequencer' : '→ biblioMONK'}</span>
        </div>
        <div className={`am-a-ell am-mono ${last?.startsWith('✗') ? 'am-a-err' : last ? 'am-a-ok' : 'am-hint'}`} aria-live="polite" title={last}>
          {last ?? 'Noch keine Generierung – Kategorie wählen und erzeugen.'}
        </div>
      </AmCard>

      <AmCard title="Varianten" style={{ flex: 1.3, minWidth: 420 }} right={<span className="am-vb">{variants.length} / 6</span>}>
        {variants.length === 0 ? (
          <span className="am-hint">Erzeugte Klänge erscheinen hier – Klick spielt sie ab.</span>
        ) : (
          <div className="am-a-variants">
            {variants.map((v) => (
              <button key={v.id} type="button" className="am-a-var" title={`${v.name} · ${v.description}`} onClick={() => preview(v)}>
                <svg viewBox="0 0 120 32" preserveAspectRatio="none" aria-hidden="true">
                  <path d={wavePath(v.parameters ?? {})} fill="none" stroke="var(--c)" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
                </svg>
                <span className="am-a-ell">▶ {v.name}</span>
                {v.url ? <em>KI</em> : null}
              </button>
            ))}
          </div>
        )}
      </AmCard>
    </div>
  );
});
