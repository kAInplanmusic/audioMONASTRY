// @vitest-environment jsdom
import React, { useEffect, useState } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const rtc = vi.hoisted(() => ({
  pluginSettings: [] as Array<(msg: unknown) => void>,
  send: vi.fn(),
}));
vi.mock('../src/utils/WebRTCManager', () => ({
  webRTCManager: {
    onSessionFeedback: () => () => {},
    onSessionState: () => () => {},
    onPluginSettings: (cb: (msg: unknown) => void) => { rtc.pluginSettings.push(cb); return () => {}; },
    sendPluginSettings: rtc.send,
    delegationProof: () => null,
  },
}));

import { flushPluginSettings, readPluginSettings, setPluginSettingsHolderCheck, startPluginSettingsSync, writePluginSettings } from '../src/utils/pluginSettings';
import { useLivePluginSettings } from '../src/hooks/useLivePluginSettings';

let revision = 0;
const fromServer = (pluginId: string, settings: Record<string, unknown>) =>
  act(() => { rtc.pluginSettings.forEach((cb) => cb({ pluginId, settings, revision: ++revision, updatedBy: 'other' })); });

function Probe({ id }: { id: string }) {
  const [value, setValue] = useState(() => (readPluginSettings<{ value?: string }>(id)?.value ?? 'start'));
  const [applied, setApplied] = useState(0);
  useEffect(() => { writePluginSettings(id, { value }); }, [id, value]);
  useLivePluginSettings<{ value?: unknown }>(id, (raw) => {
    setApplied((n) => n + 1);
    if (typeof raw.value === 'string') setValue(raw.value);
  });
  return <div><span data-testid="value">{value}</span><span data-testid="applied">{applied}</span></div>;
}

beforeAll(() => {
  startPluginSettingsSync();
  setPluginSettingsHolderCheck(() => true);
});
afterEach(() => { cleanup(); rtc.send.mockClear(); });

describe('useLivePluginSettings', () => {
  it('shows an external update (undo/redo, delegation) in the open terminal', () => {
    render(<Probe id="song" />);
    flushPluginSettings('song');
    fromServer('song', { value: 'undo-stand' });
    expect(screen.getByTestId('value').textContent).toBe('undo-stand');
  });

  it('does not loop: applying the server state writes nothing back', () => {
    render(<Probe id="voice" />);
    flushPluginSettings('voice');
    rtc.send.mockClear();
    fromServer('voice', { value: 'vom-server' });
    flushPluginSettings('voice');
    expect(rtc.send).not.toHaveBeenCalled();
    fromServer('voice', { value: 'vom-server' });
    expect(screen.getByTestId('applied').textContent).toBe('1');
  });

  it('does not report its own pending write back to the terminal', () => {
    render(<Probe id="record" />);
    act(() => { writePluginSettings('record', { value: 'eigen' }); });
    fromServer('record', { value: 'veraltet' });
    expect(screen.getByTestId('applied').textContent).toBe('0');
  });

  it('ignores updates for other plugins', () => {
    render(<Probe id="sound" />);
    flushPluginSettings('sound');
    fromServer('stem', { value: 'fremd' });
    expect(screen.getByTestId('value').textContent).toBe('start');
    expect(screen.getByTestId('applied').textContent).toBe('0');
  });
});
