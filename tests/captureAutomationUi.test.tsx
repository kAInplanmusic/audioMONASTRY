// @vitest-environment jsdom
/**
 * J4 Rest · „Automation übernehmen“ im Rack und Persistenz der Lanes im
 * Session-Plugin-Stand (Bereich `automation`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const { sent, commits, laneListeners, rejectListeners } = vi.hoisted(() => ({
  sent: [] as Array<{ pluginId: string; settings: Record<string, unknown> }>,
  commits: [] as unknown[],
  laneListeners: new Set<(m: unknown) => void>(),
  rejectListeners: new Set<(m: unknown) => void>(),
}));

vi.mock('../src/utils/WebRTCManager', () => ({
  webRTCManager: {
    userId: 'u1',
    isMainOutOwner: false,
    delegationProof: () => null,
    sendPluginSettings: (pluginId: string, settings: Record<string, unknown>) => sent.push({ pluginId, settings }),
    sendCaptureAutomationCommit: (req: unknown) => commits.push(req),
    onCaptureAutomationLane: (cb: (m: unknown) => void) => { laneListeners.add(cb); return () => laneListeners.delete(cb); },
    onCaptureAutomationRejected: (cb: (m: unknown) => void) => { rejectListeners.add(cb); return () => rejectListeners.delete(cb); },
    onSessionState: () => () => undefined,
    onPluginSettings: () => () => undefined,
  },
}));
vi.mock('../src/core/clock/MonastryMasterClock', () => ({ masterClock: { getServerOffsetMs: () => 0 } }));

import { CaptureAutomationControls } from '../src/components/CaptureAutomationControls';
import { readPluginSettings, setPluginSettingsHolderCheck, writePluginSettings } from '../src/utils/pluginSettings';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import { movesToLane } from '../src/core/automation/captureAutomation';
import {
  AUTOMATION_SECTION, captureRangeToSteps, captureRejectionMessage, mergeCapturedLane, preserveAutomationSettings, timelineFromSettings,
} from '../src/core/automation/automationSession';

let holder = true;

function sampleLane(pluginId = 'eq') {
  const moves = [0, 4, 8, 12, 16].map((step, i) => ({ serverMs: i, step, userId: 'u1', path: 'gain', value: i / 4 }));
  return movesToLane(moves, { pluginId, path: 'gain', fromStep: 0, toStep: 16, bpm: 120, min: 0, max: 1 })!.lane;
}

beforeEach(() => {
  holder = true;
  sent.length = 0; commits.length = 0;
  setPluginSettingsHolderCheck(() => holder);
});
afterEach(() => { cleanup(); });

describe('CaptureAutomationControls', () => {
  it('ist nur für den Halter sichtbar', () => {
    const { rerender } = render(<CaptureAutomationControls pluginId="eq" name="eqMONK" ownedByMe={false} />);
    expect(screen.queryByRole('button', { name: /Automation übernehmen/ })).toBeNull();
    rerender(<CaptureAutomationControls pluginId="eq" name="eqMONK" ownedByMe />);
    expect(screen.getByRole('button', { name: /Automation übernehmen/ })).toBeTruthy();
  });

  it('sendet capture-automation-commit mit Takt-Bereich und Parameter', () => {
    writePluginSettings('mixer', { playing: true, bpm: 120, anchorServerMs: 0, anchorStep: 0, stepCount: 16, epoch: 1 }, { section: 'clock' });
    writePluginSettings('eq', { gain: 0.5, q: 1 });
    render(<CaptureAutomationControls pluginId="eq" name="eqMONK" ownedByMe />);
    fireEvent.click(screen.getByRole('button', { name: /Automation übernehmen/ }));
    fireEvent.change(screen.getByLabelText('Parameter'), { target: { value: 'q' } });
    fireEvent.change(screen.getByLabelText('Bereich'), { target: { value: 'bars' } });
    fireEvent.change(screen.getByLabelText('von Takt'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('bis Takt'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Übernehmen' }));
    expect(commits).toEqual([{ pluginId: 'eq', path: 'q', fromStep: 16, toStep: 48, bpm: 120 }]);
  });

  it('übernimmt eine empfangene Lane in die Timeline des Plugins (Session-Stand)', () => {
    writePluginSettings('eq', { gain: 0.5 });
    render(<CaptureAutomationControls pluginId="eq" name="eqMONK" ownedByMe />);
    act(() => { laneListeners.forEach((l) => l({ pluginId: 'eq', userId: 'u1', lane: sampleLane() })); });
    const timeline = timelineFromSettings(readPluginSettings('eq'));
    expect(timeline.getLaneFor('eq', 'gain')?.points.length).toBeGreaterThanOrEqual(2);
    expect(readPluginSettings<Record<string, unknown>>('eq')?.gain).toBe(0.5);
    expect(sent.some((s) => s.pluginId === 'eq' && AUTOMATION_SECTION in s.settings)).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('übernommen');
  });

  it('zeigt Ablehnungsgründe auf Deutsch', () => {
    render(<CaptureAutomationControls pluginId="eq" name="eqMONK" ownedByMe />);
    act(() => { rejectListeners.forEach((l) => l({ pluginId: 'eq', reason: 'not-owner' })); });
    expect(screen.getByRole('status').textContent).toBe('Nur der Halter dieses Plugins kann Automation übernehmen.');
    expect(captureRejectionMessage('empty')).toContain('keine Bewegungen');
  });

  it('Nicht-Halter schreibt nichts (Client und Server)', () => {
    holder = false;
    render(<CaptureAutomationControls pluginId="drop" name="dropMONK" ownedByMe={false} />);
    act(() => { laneListeners.forEach((l) => l({ pluginId: 'drop', userId: 'u1', lane: sampleLane('drop') })); });
    expect(sent.filter((s) => s.pluginId === 'drop')).toEqual([]);
    const session = new AuthoritativeSession({ lockTtlMs: 60_000 });
    session.acquireLock('drop', 'alice', 1000, 60_000);
    const res = session.setPluginSettings('drop', 'bob', { [AUTOMATION_SECTION]: mergeCapturedLane(null, sampleLane('drop')) }, 1001);
    expect(res).toEqual({ ok: false, reason: 'not-owner' });
  });
});

describe('Persistenz der Lanes', () => {
  it('Round-trip über Session-Serialisierung zum nächsten Halter', () => {
    const session = new AuthoritativeSession({ lockTtlMs: 60_000 });
    session.acquireLock('eq', 'alice', 1000, 60_000);
    const settings = { gain: 0.5, [AUTOMATION_SECTION]: mergeCapturedLane({ gain: 0.5 }, sampleLane()) };
    expect('reason' in session.setPluginSettings('eq', 'alice', settings, 1001)).toBe(false);
    const restored = AuthoritativeSession.restore(JSON.parse(JSON.stringify(session.serialize(1002))));
    const lane = timelineFromSettings(restored.getPluginSettings('eq')?.settings).getLaneFor('eq', 'gain');
    expect(lane?.points).toEqual(sampleLane().points);
  });

  it('ganze Terminal-Schreibvorgänge behalten den Automations-Bereich', () => {
    const prev = { gain: 1, [AUTOMATION_SECTION]: { lanes: [] } };
    expect(preserveAutomationSettings({ gain: 2 }, prev)).toEqual({ gain: 2, [AUTOMATION_SECTION]: { lanes: [] } });
  });

  it('Bereichswahl in 16tel', () => {
    expect(captureRangeToSteps({ kind: 'last', bars: 2 }, 100)).toEqual({ fromStep: 68, toStep: 100 });
    expect(captureRangeToSteps({ kind: 'bars', fromBar: 3, toBar: 2 }, 0)).toBeNull();
  });
});
