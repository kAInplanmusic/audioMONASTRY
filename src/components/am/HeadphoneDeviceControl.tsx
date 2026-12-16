/**
 * TODO 5.2 / G7: Kopfhörer-Geräteauswahl im Bereich „Dein Monitor“.
 * Privat je Nutzer, nur Arbeitsspeicher. Legt nur den eigenen Binaural-Monitor
 * (🎧 3D) auf das gewählte Gerät; der Main-Monitor bleibt auf seinem Gerät.
 * Ein aktives eigenes Gerät wird als `cueSink` an `MonitorSinkWarning` gegeben.
 * TODO G7: Der Mixer-Halter kann den DJ-Cue auf das gewählte Gerät legen
 * (Cue/Mix-Regler + Kopfhörerpegel); Main bleibt auf dem Monitor-Gerät.
 */
import React, { useEffect, useRef, useState } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { DjCueDeviceController } from '../../audio/djCueDevice';
import * as Tone from '../../core/audio/compat/nativeAudioKit';
import {
  getHeadphoneSelection, selectHeadphoneOutput, subscribeHeadphoneSelection, watchHeadphoneOutputs,
  type HeadphoneSelectionState,
} from '../../audio/spatial/headphoneDeviceSelection';
import { MonitorSinkWarning, headphoneCueSink } from '../AudioSinkWarning';

export function useHeadphoneSelection(): HeadphoneSelectionState {
  const [s, setS] = useState(getHeadphoneSelection);
  useEffect(() => {
    const unsubscribe = subscribeHeadphoneSelection(setS);
    const unwatch = watchHeadphoneOutputs();
    return () => { unsubscribe(); unwatch(); };
  }, []);
  return s;
}

let cueController: DjCueDeviceController | null = null;
function djCueController(): DjCueDeviceController {
  cueController ??= new DjCueDeviceController({
    sink: audioEngine.v2LiveSink,
    setCueDevice: (cfg) => audioEngine.setCueDevice(cfg),
    isMixerHolder: () => audioEngine.isMainHolderActive(),
  });
  return cueController;
}

export function HeadphoneDeviceControl({ mainHolder }: { mainHolder: boolean }): React.ReactElement {
  const s = useHeadphoneSelection();
  const ctx = (Tone.context as unknown as { rawContext?: AudioContext } | undefined)?.rawContext ?? null;
  const [cueOn, setCueOn] = useState(false);
  const [cueActiveId, setCueActiveId] = useState<string | null>(null);
  const [cueNotice, setCueNotice] = useState<string | null>(null);
  const [mix, setMix] = useState(() => djCueController().mixSettings);
  const startSeq = useRef(0);
  useEffect(() => djCueController().subscribe(setCueActiveId), []);
  // Gerät/Halter/Schalter geändert → neu legen; Gerät weg oder kein Halter → Standard.
  useEffect(() => {
    const ctl = djCueController();
    const want = mainHolder && cueOn ? s.selectedId : null;
    if (want === ctl.activeDeviceId) return;
    const seq = ++startSeq.current;
    if (!want) { ctl.stop(); return; }
    // Mikrotask: App setzt den Halterstatus der Engine im selben Commit (Eltern-Effekt läuft danach).
    void Promise.resolve().then(() => (seq === startSeq.current ? ctl.start(want) : null)).then((r) => {
      if (!r) return;
      if (seq !== startSeq.current) return;
      setCueNotice(r.fallbackError ? `DJ-Cue: Kopfhörergerät nicht nutzbar (${r.fallbackError}) – Cue bleibt im Monitor-Mix.` : null);
    }).catch(() => { /* überholt */ });
  }, [mainHolder, cueOn, s.selectedId]);
  const activeDevice = s.activeId ?? cueActiveId;
  const cueSink = activeDevice ? headphoneCueSink(ctx, activeDevice) : undefined;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-testid="headphone-device-control">
      {s.supported ? (
        <select className="am-sel" aria-label="Kopfhörergerät (🎧 3D)" value={s.selectedId ?? ''}
          title={mainHolder
            ? 'Eigenes Gerät für 🎧 3D und – mit „Cue → Kopfhörer“ – für den DJ-Cue. Main bleibt auf dem Monitor-Gerät.'
            : 'Eigenes Gerät für 🎧 3D – privat, Main-Monitor bleibt auf seinem Gerät'}
          onChange={(e) => selectHeadphoneOutput(e.target.value || null)}>
          <option value="">Kopfhörer: Standard</option>
          {s.devices.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label}</option>)}
        </select>
      ) : (
        <span className="am-hint" role="note" data-testid="headphone-unsupported">
          Kopfhörer-Geräteauswahl: dieser Browser kann kein eigenes Ausgabegerät (setSinkId) – 🎧 3D folgt dem Monitor-Ausgang.
        </span>
      )}
      {mainHolder && s.supported ? (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-testid="dj-cue-device">
          <label className="am-lbl" title="DJ-Cue getrennt auf das gewählte Kopfhörergerät; Main bleibt auf dem Monitor-Gerät">
            <input type="checkbox" checked={cueOn} disabled={!s.selectedId} onChange={(e) => setCueOn(e.target.checked)} /> Cue → Kopfhörer
          </label>
          {cueActiveId ? <>
            <input type="range" min={0} max={1} step={0.01} value={mix.mix} aria-label="Cue/Mix (Kopfhörer)"
              onChange={(e) => { djCueController().setMix({ mix: Number(e.target.value) }); setMix(djCueController().mixSettings); }} />
            <input type="range" min={0} max={1} step={0.01} value={mix.gain} aria-label="Kopfhörerpegel"
              onChange={(e) => { djCueController().setMix({ gain: Number(e.target.value) }); setMix(djCueController().mixSettings); }} />
          </> : null}
        </span>
      ) : null}
      {cueNotice ? <span className="am-hint" role="status" data-testid="dj-cue-notice">{cueNotice}</span> : null}
      {s.notice ? <span className="am-hint" role="status" data-testid="headphone-notice">{s.notice}</span> : null}
      <MonitorSinkWarning cueSink={cueSink} />
    </span>
  );
}
