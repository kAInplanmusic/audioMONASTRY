import React, { useEffect, useMemo, useState } from 'react';
import { webRTCManager } from '../utils/WebRTCManager';
import { flushPluginSettings, isPluginSettingsHolder, readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { masterClock } from '../core/clock/MonastryMasterClock';
import { SHARED_CLOCK_SECTION, localToServerMs, parseSharedClock, sharedClockPosition } from '../core/audio/live/sharedTransportClock';
import {
  AUTOMATION_SECTION, captureRangeToSteps, playbackMeta, setLaneEnabled, timelineFromSettings, captureRejectionMessage, mergeCapturedLane, numericParameterPaths, parameterPathLabel, type CaptureRange,
} from '../core/automation/automationSession';
import { readProjectTimeSignature } from '../core/session/projectTimeSignature';

/**
 * J4 „Automation übernehmen“ im Rack: nur für den Halter sichtbar. Sendet
 * `capture-automation-commit`; die Lane kommt per `capture-automation-lane`
 * zurück und wird in die Timeline des Plugins im Session-Stand übernommen
 * (Bereich `automation`, Server prüft Halter/Delegation).
 */
export const CaptureAutomationControls: React.FC<{ pluginId: string; name: string; ownedByMe: boolean }> = ({ pluginId, name, ownedByMe }) => {
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState('');
  const [rangeKind, setRangeKind] = useState<'1' | '2' | '4' | '8' | 'bars'>('1');
  const [fromBar, setFromBar] = useState(1);
  const [toBar, setToBar] = useState(1);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const offLane = webRTCManager.onCaptureAutomationLane?.((msg: any) => {
      if (String(msg?.pluginId ?? '') !== pluginId || msg?.userId !== webRTCManager.userId || !msg?.lane) return;
      if (!isPluginSettingsHolder(pluginId)) return;
      try {
        const section = mergeCapturedLane(readPluginSettings(pluginId), msg.lane, Number(msg.startStep), { timeBase: msg.timeBase, bpm: msg.bpm });
        writePluginSettings(pluginId, section, { section: AUTOMATION_SECTION });
        flushPluginSettings(pluginId);
        setMessage(`Automation für „${parameterPathLabel(String(msg.lane.parameterId))}“ übernommen (${msg.lane.points?.length ?? 0} Punkte).`);
      } catch {
        setMessage('Automation konnte nicht übernommen werden.');
      }
    });
    const offRejected = webRTCManager.onCaptureAutomationRejected?.((msg: any) => {
      if (String(msg?.pluginId ?? '') !== pluginId) return;
      setMessage(captureRejectionMessage(msg?.reason));
    });
    return () => { offLane?.(); offRejected?.(); };
  }, [pluginId]);

  const params = useMemo(() => (open ? numericParameterPaths(readPluginSettings(pluginId)) : []), [open, pluginId]);

  if (!ownedByMe) return null;

  const stored = open ? readPluginSettings(pluginId) : null;
  const lanes = open ? timelineFromSettings(stored).listLanes() : [];
  const meta = open ? playbackMeta(stored) : {};
  const toggleLane = (laneId: string, enabled: boolean): void => {
    const section = setLaneEnabled(readPluginSettings(pluginId), laneId, enabled);
    if (!section) return;
    writePluginSettings(pluginId, section, { section: AUTOMATION_SECTION });
    flushPluginSettings(pluginId);
    setMessage(null);
  };

  const submit = (): void => {
    const clock = parseSharedClock(readPluginSettings('mixer', { section: SHARED_CLOCK_SECTION }));
    if (!clock) { setMessage(captureRejectionMessage('no-transport')); return; }
    const chosen = path || params[0] || '';
    if (!chosen) { setMessage(captureRejectionMessage('invalid')); return; }
    const range: CaptureRange = rangeKind === 'bars'
      ? { kind: 'bars', fromBar, toBar }
      : { kind: 'last', bars: Number(rangeKind) as 1 | 2 | 4 | 8 };
    const now = sharedClockPosition(clock, localToServerMs(performance.now(), masterClock.getServerOffsetMs()));
    const steps = captureRangeToSteps(range, now, readProjectTimeSignature());
    if (!steps) { setMessage(captureRejectionMessage('invalid')); return; }
    setMessage(null);
    webRTCManager.sendCaptureAutomationCommit({ pluginId, path: chosen, ...steps, bpm: clock.bpm });
  };

  return (
    <span className="am-capture">
      <button type="button" className="am-tool" aria-expanded={open} aria-label={`${name} Automation übernehmen`}
        title="Reglerbewegungen als Automations-Lane übernehmen" onClick={() => setOpen((v) => !v)}>
        Automation übernehmen
      </button>
      {open && (
        <span role="group" aria-label={`${name} Automation-Bereich`}>
          <select aria-label="Parameter" value={path || params[0] || ''} onChange={(e) => setPath(e.target.value)}>
            {params.map((p) => <option key={p} value={p}>{parameterPathLabel(p)}</option>)}
          </select>
          <select aria-label="Bereich" value={rangeKind} onChange={(e) => setRangeKind(e.target.value as typeof rangeKind)}>
            <option value="1">letzter Takt</option>
            <option value="2">letzte 2 Takte</option>
            <option value="4">letzte 4 Takte</option>
            <option value="8">letzte 8 Takte</option>
            <option value="bars">Takte von–bis</option>
          </select>
          {rangeKind === 'bars' && (
            <>
              <input type="number" min={1} aria-label="von Takt" value={fromBar} onChange={(e) => setFromBar(Number(e.target.value))} />
              <input type="number" min={1} aria-label="bis Takt" value={toBar} onChange={(e) => setToBar(Number(e.target.value))} />
            </>
          )}
          <button type="button" className="am-tool" onClick={submit}>Übernehmen</button>
          {lanes.map((l) => (
            <label key={l.id}>
              <input type="checkbox" checked={meta[l.id]?.enabled !== false}
                onChange={(e) => toggleLane(l.id, e.target.checked)} />
              {` Lane ${parameterPathLabel(l.parameterId)}`}
            </label>
          ))}
        </span>
      )}
      {message && <span role="status">{message}</span>}
    </span>
  );
};
