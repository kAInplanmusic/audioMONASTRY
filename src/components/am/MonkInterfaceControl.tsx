/**
 * TODO 5.3: Schalter „MONK Interface“ (virtuelles Testgerät) in „Dein Monitor“.
 * Privat je Nutzer, nur Arbeitsspeicher, Standard aus.
 */
import React, { useEffect, useState } from 'react';
import { monkInterface } from '../../audio/spatial/monkInterface';

export function MonkInterfaceControl(): React.ReactElement {
  const [s, setS] = useState(monkInterface.getState);
  useEffect(() => monkInterface.subscribe(setS), []);
  const text = s.status === 'connected' ? `${s.channels} Kanäle${s.latencyMs === null ? '' : `, ${Math.round(s.latencyMs)} ms`}`
    : s.status === 'waiting' ? 'wartet: spatialMONK und Wiedergabe starten' : s.notice ?? 'verbindet';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-testid="monk-interface-control">
      <label className="am-lbl" title="Virtuelle Mehrkanal-Soundkarte auf diesem Rechner (12/16/24/32) – Testgerät, kein Hardwareausgang, ohne Subs">
        <input type="checkbox" checked={s.enabled} onChange={(e) => monkInterface.setEnabled(e.target.checked)} /> MONK Interface
      </label>
      {s.enabled ? <span className="am-hint" role="status">{text}</span> : null}
    </span>
  );
}
