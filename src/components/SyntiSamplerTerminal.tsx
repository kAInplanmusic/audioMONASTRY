import React, { useEffect, useState } from 'react';
import { useSamples } from '../context/SampleContext';
import { controlHub } from '../core/hardware/ControlHub';
import { isPluginSettingsHolder } from '../utils/pluginSettings';
import { playExternalNote, type SyntiSectionId } from '../utils/syntiSession';
import { SynthesizerTerminal } from './SynthesizerTerminal';
import { SamplerTerminal } from './SamplerTerminal';
import { McpTerminal } from './McpTerminal';
import { AmCard } from './am/amUi';
import { useBigView } from '../hooks/useBigView';
import { usePluginState } from '../hooks/usePluginState';
import { webRTCManager } from '../utils/WebRTCManager';

/**
 * syntisamplerMONK
 * ================
 * Drei Bereiche, ein Klangerzeuger: SYNTH (Schicht-Synth, DX7, Granular),
 * SAMPLE (32 Pads mit Slices, Schleifen, Rückwärtslauf) und MPC (16 Pads).
 * Die Oberfläche zeigt und ändert nur den Session-Stand; Ton und Muster laufen
 * im Worklet weiter, auch wenn das Fenster zu ist oder ein anderer Bereich offen.
 */
const TABS: { id: SyntiSectionId; label: string; hint: string }[] = [
  { id: 'synth', label: 'SYNTH', hint: 'Synthesizer: Schichten, DX7, Granular' },
  { id: 'sampler', label: 'SAMPLE', hint: 'Sampler: Slice, Loop, Reverse' },
  { id: 'mpc', label: 'MPC', hint: 'Pads und Muster' },
];

export const SyntiSamplerTerminal = React.memo(function SyntiSamplerTerminal() {
  const [tab, setTab] = useState<SyntiSectionId>('synth');
  const { takeoverRequest } = useSamples();

  // „In Sampler/MPC übernehmen“ öffnet den passenden Bereich.
  useEffect(() => {
    if (takeoverRequest?.pluginId === 'sampler') setTab('sampler');
    if (takeoverRequest?.pluginId === 'mcp') setTab('mpc');
  }, [takeoverRequest]);

  // Angeschlossene Tastatur bzw. Pads spielen den offenen Bereich (nur beim Halter).
  useEffect(() => controlHub.onControlEvent((ev) => {
    if (ev.messageType !== 'noteOn' && ev.messageType !== 'noteOff') return;
    if (!isPluginSettingsHolder('syntisampler')) return;
    playExternalNote(tab, ev.parameter, ev.messageType === 'noteOn' ? ev.value / (ev.resolution || 127) : 0);
  }), [tab]);

  const { lockStatus } = usePluginState('syntisampler', 'PRO');
  const locked = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const big = useBigView().current === 'syntisampler' ? { section: tab, onSection: setTab, disabled: locked } : undefined;

  return (
    <div className="am-c-wrap am-c-ui">
      <AmCard title="Bereich" style={{ width: 104, flex: 'none' }}>
        <div className="am-c-vseg" role="tablist" aria-label="syntisamplerMONK Bereiche">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} title={t.hint}
              className={tab === t.id ? 'am-on' : ''} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      </AmCard>
      {tab === 'synth' && <SynthesizerTerminal big={big} />}
      {tab === 'sampler' && <SamplerTerminal big={big} />}
      {tab === 'mpc' && <McpTerminal big={big} />}
    </div>
  );
});
