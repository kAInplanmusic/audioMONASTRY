// @vitest-environment jsdom
// TODO 3.5 / H1–H4: BackendMainProcessorControls folgt dem Session-Stand live
// (Undo/Redo, anderer Halter) ohne Echo-Schreiben.
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ write: vi.fn(), read: vi.fn((): unknown => null) }));

vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me', onSessionState: () => () => {}, onPluginSettings: () => () => {} } }));
vi.mock('../src/utils/pluginSettings', () => ({
  readPluginSettings: m.read,
  writePluginSettings: m.write,
  flushPluginSettings: () => {},
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {} }));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { BackendMainProcessorControls } from '../src/components/BackendMainProcessorControls';

afterEach(() => { cleanup(); vi.clearAllMocks(); m.read.mockReturnValue(null); });

describe('BackendMainProcessorControls', () => {
  it('übernimmt `backendMain` live aus der Session (Undo/Redo)', () => {
    m.read.mockReturnValue({ gain: 1 });
    render(<BackendMainProcessorControls pluginId="master" disabled={false} />);
    const input = screen.getByLabelText('master Main Summenpegel') as HTMLInputElement;
    expect(input.value).toBe('1');
    act(() => { emitPluginSettings('master', { backendMain: { gain: 0.25 } }); });
    expect(input.value).toBe('0.25');
    expect(m.write).not.toHaveBeenCalled();
  });
});
