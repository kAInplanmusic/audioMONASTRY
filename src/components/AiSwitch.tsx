import React, { useState, useSyncExternalStore } from 'react';
import { getAiOperatingMode, onAiOperatingModeChange } from '../core/ai/aiGate';
import { aiSwitchedOn, requestAiSwitch } from '../core/ai/aiMode';

/** „KI AN/AUS“ für die ganze Session. Aus = lokaler Ersatz. Schalten darf nur der Mixer-Halter. */
export function AiSwitch({ mainHolder, onNotice }: { mainHolder: boolean; onNotice: (text: string) => void }): React.ReactElement {
  const on = aiSwitchedOn(useSyncExternalStore(onAiOperatingModeChange, getAiOperatingMode, getAiOperatingMode));
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    const problem = await requestAiSwitch(!on);
    setBusy(false);
    if (problem) onNotice(problem);
  };
  return (
    <button type="button" className={`am-mi ${on ? 'am-on' : ''}`} aria-pressed={on} disabled={!mainHolder || busy}
      aria-label="KI der Session an oder aus" onClick={() => { void toggle(); }}
      title={mainHolder ? 'Aus = lokaler Ersatz, laufende KI-Aufträge werden abgebrochen' : 'Schalten darf nur der Mixer-Halter'}>
      KI {on ? 'AN' : 'AUS (lokaler Ersatz)'}
    </button>
  );
}
