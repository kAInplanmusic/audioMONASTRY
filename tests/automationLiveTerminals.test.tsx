// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ automate: vi.fn(), samples: { samples: [] } }));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => m.samples }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => [] }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: false } }) }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'u1' } }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => false,
  mergeKnown: (defaults: Record<string, unknown>, saved: unknown) => {
    const out = { ...defaults };
    if (saved && typeof saved === 'object') for (const [k, v] of Object.entries(saved)) if (k in defaults && typeof v === typeof defaults[k]) out[k] = v;
    return out;
  },
  readPluginSettings: () => null,
  writePluginSettings: () => {},
}));
vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: new Proxy({ automateItSynthParam: m.automate, synti: { onStep: () => () => {}, noteOff: () => {} } } as Record<string | symbol, unknown>, {
    get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : vi.fn()),
  }),
}));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { useLivePluginSettings } from '../src/hooks/useLivePluginSettings';
import { SynthesizerTerminal } from '../src/components/SynthesizerTerminal';
import { AUTOMATION_SECTION, mergeCapturedLane } from '../src/core/automation/automationSession';
import { AutomationTimeline } from '../src/core/audio/state/automationTimeline';

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

function automation(path: string) {
  const t = new AutomationTimeline();
  const id = t.createLane('x', path, { min: 0, max: 100, defaultValue: 0 });
  t.addPoints(id, [{ timeSec: 0, value: 0 }, { timeSec: 16, value: 100 }]);
  return mergeCapturedLane({}, t.getLane(id)!, 0, { timeBase: 'step' });
}

describe('J4-Rest 3: Terminals übernehmen Settings live', () => {
  it('syntisampler/Synth: Cutoff aus dem Session-Stand steht sofort in der Anzeige und trifft nicht instruMONK', () => {
    render(<SynthesizerTerminal />);
    act(() => emitPluginSettings('syntisampler', { synth: { patch: { layers: [{ source: 'va', filter: 2, cutoff: 4321 }] } } }));
    expect(screen.getByRole('slider', { name: /^Eckfrequenz/ }).getAttribute('aria-valuetext')).toMatch(/4[.,]3/);
    expect(m.automate).not.toHaveBeenCalled();
  });
});

describe('J4-Rest 4: Empfänger rampen 10-Hz-Stufen', () => {
  function Probe({ onValue }: { onValue: (v: number) => void }) {
    useLivePluginSettings<{ p?: { v?: number } }>('probe', (s) => { if (typeof s.p?.v === 'number') onValue(s.p.v); });
    return null;
  }

  it('automatisierter Wert kommt über Zwischenwerte an, nicht als Sprung', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const seen: number[] = [];
    render(<Probe onValue={(v) => seen.push(v)} />);
    const section = automation('p.v');
    act(() => emitPluginSettings('probe', { p: { v: 0 }, [AUTOMATION_SECTION]: section }));
    act(() => emitPluginSettings('probe', { p: { v: 10 }, [AUTOMATION_SECTION]: section }));
    act(() => { vi.advanceTimersByTime(120); });
    expect(seen[0]).toBe(0);
    expect(seen[seen.length - 1]).toBe(10);
    const mids = seen.filter((v) => v > 0 && v < 10);
    expect(mids.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
  });

  it('eigene Wiedergabe (lokal) und Werte ohne Lane gehen direkt durch', () => {
    vi.useFakeTimers();
    const seen: number[] = [];
    render(<Probe onValue={(v) => seen.push(v)} />);
    const section = automation('p.v');
    act(() => emitPluginSettings('probe', { p: { v: 0 }, [AUTOMATION_SECTION]: section }));
    act(() => emitPluginSettings('probe', { p: { v: 10 }, [AUTOMATION_SECTION]: section }, { local: true }));
    expect(seen).toEqual([0, 10]);
    act(() => emitPluginSettings('probe', { p: { v: 20 } }));
    expect(seen).toEqual([0, 10, 20]);
  });
});
