/**
 * TODO 2.6 I1: Metronom-Schalter + Lautstärke im Bereich „Dein Monitor“.
 * Privat und gerätebezogen: der Stand liegt nur im Arbeitsspeicher
 * (`audiomonastry_metronome` in MEMORY_ONLY_KEYS), nie in der Session.
 * Der Klick entsteht im Worklet aus der Transport-Uhr und geht nur in den
 * lokalen Monitor-Ausgang – nie auf Main/PA/Backend-Main.
 * Die Taktart (I3) kommt aus dem gemeinsamen mixerMONK-Stand.
 */
import React, { useEffect, useState } from 'react';
import { audioEngine, setProjectClockMeterReader } from '../../utils/audioEngine';
import { storageGetJson, storageSetJson } from '../../utils/storage';
import { readProjectTempoMap, readProjectTimeSignature } from '../../core/session/projectTimeSignature';
import { METRONOME_TOGGLE_EVENT } from '../../core/input/shortcuts';
import { formatClickAlignment, type ClickAlignment } from '../../core/audio/live/followClickAlign';

export const METRONOME_KEY = 'audiomonastry_metronome';

interface MetronomeSettings { on: boolean; volume: number }

function readSettings(): MetronomeSettings {
  const raw = storageGetJson<Partial<MetronomeSettings>>(METRONOME_KEY);
  const volume = typeof raw?.volume === 'number' && Number.isFinite(raw.volume) ? Math.max(0, Math.min(1, raw.volume)) : 0.5;
  return { on: raw?.on === true, volume };
}

export function MetronomeControl(): React.ReactElement {
  const [settings, setSettings] = useState<MetronomeSettings>(readSettings);
  // TODO I1: angewandter Folger-Klick-Angleich (nur Nicht-Halter; Halter: null).
  const [align, setAlign] = useState<ClickAlignment | null>(null);
  useEffect(() => {
    const read = () => {
      const a = audioEngine.followClickAlignment;
      setAlign((p) => (p?.source === a?.source && Math.round(p?.delayMs ?? -1) === Math.round(a?.delayMs ?? -1) ? p : a ? { ...a } : null));
    };
    read();
    const id = window.setInterval(read, 1000);
    return () => window.clearInterval(id);
  }, []);

  // K3: Kürzel „M“ (privat, kein Lock nötig).
  useEffect(() => {
    const toggle = () => setSettings((p) => ({ ...p, on: !p.on }));
    window.addEventListener(METRONOME_TOGGLE_EVENT, toggle);
    return () => window.removeEventListener(METRONOME_TOGGLE_EVENT, toggle);
  }, []);

  // TODO 2.6 I4: gemeinsame Phase (Halter-Anker, Folger) liest die Tempo-Map der Session.
  useEffect(() => {
    setProjectClockMeterReader(() => ({ tempoMap: readProjectTempoMap(), timeSignature: readProjectTimeSignature() }));
  }, []);

  useEffect(() => {
    storageSetJson(METRONOME_KEY, settings);
    const push = () => {
      const timeSignature = readProjectTimeSignature();
      audioEngine.v2LiveSink.setMetronome({ enabled: settings.on, volume: settings.volume, timeSignature });
      // TODO 2.6 I4: Tempo-Map an Transport/Metronom (leer → nichts gesendet).
      audioEngine.v2LiveSink.setTempoMap(readProjectTempoMap(), timeSignature);
    };
    push();
    // Taktart kann der mixerMONK-Halter jederzeit ändern (UI-Takt, nicht Audio-Thread).
    const id = window.setInterval(push, 1000);
    return () => window.clearInterval(id);
  }, [settings]);

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <button type="button" className="am-btn" aria-pressed={settings.on}
        aria-label="Metronom im eigenen Monitor"
        title="Klick nur in deinem Monitor, nie auf Main"
        onClick={() => setSettings((p) => ({ ...p, on: !p.on }))}>
        {settings.on ? 'KLICK AN' : 'KLICK AUS'}
      </button>
      <input type="range" min={0} max={1} step={0.05} value={settings.volume}
        aria-label="Metronom-Lautstärke" style={{ width: 64 }}
        onChange={(e) => setSettings((p) => ({ ...p, volume: Number(e.target.value) }))} />
      {align ? <span className="am-hint" role="status" data-click-align={align.source}
        title={align.source === 'konfiguriert' ? 'Konfigurierter Main-Vorlauf, keine Messung auf diesem Gerät' : 'Gemessene Main-Ausspielverzögerung (geglättet)'}>
        {formatClickAlignment(align)}</span> : null}
    </span>
  );
}
