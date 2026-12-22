// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Issue #46: Halterwechsel und fremder Session-Stand während REC und PLAY im spatialMONK. */
type Listener = (settings: Record<string, unknown> | null) => void;
const mocks = vi.hoisted(() => ({
  holder: true, write: vi.fn(), sections: {} as Record<string, unknown>, root: null as unknown,
  listeners: new Set<(settings: Record<string, unknown> | null) => void>(), track: vi.fn(),
}));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => mocks.holder,
  readPluginSettings: (_id: string, o?: { section?: string }) => o?.section ? mocks.sections[o.section] ?? null : mocks.root,
  writePluginSettings: mocks.write,
  subscribeSpatialSettings: (l: Listener) => { mocks.listeners.add(l); return () => { mocks.listeners.delete(l); }; },
}));
vi.mock('../src/utils/storage', () => ({ storageGetJson: () => null, storageSetJson: vi.fn() }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {
  getSpatialSetups: () => [{ id: '2.0', label: '2.0' }], setSpatialSetup: vi.fn(), setSpatialMode: vi.fn(),
  setSpatialPosition: vi.fn(), v2LiveSink: { setSpatialTrackPosition: mocks.track },
} }));
vi.mock('../src/core/clock/MonastryMasterClock', () => ({ masterClock: { getServerOffsetMs: () => 0 } }));

import { SpatialRack } from '../src/components/am/SpatialRack';

const path = { version: 1, duration: 60, points: [{ time: 0, x: -1, y: 0 }, { time: 60, x: 1, y: 0 }] };
const openPaths = () => {
  render(<SpatialRack />);
  fireEvent.click(screen.getByRole('button', { name: /Kanal Drops/ }));
  fireEvent.click(screen.getByRole('tab', { name: /Pfade|Paths/i }));
};
const button = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const pressed = (name: RegExp) => button(name).getAttribute('aria-pressed');
/** Halterwechsel; das Rack fragt den Halter alle 250 ms ab. */
const setHolder = (owns: boolean) => act(() => { mocks.holder = owns; vi.advanceTimersByTime(300); });

beforeEach(() => {
  vi.useFakeTimers(); mocks.holder = true; mocks.sections = {}; mocks.listeners.clear();
  mocks.root = { enabled: { channel1: true }, recordedPaths: { channel1: path } };
  mocks.write.mockClear(); mocks.track.mockClear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('spatialMONK: Halterwechsel während REC und PLAY', () => {
  it('Lock-Verlust während REC verwirft die Aufnahme und schreibt nichts', () => {
    openPaths();
    fireEvent.click(button(/^REC$/));
    expect(pressed(/^STOP REC$/)).toBe('true');
    mocks.write.mockClear();
    setHolder(false);
    expect(pressed(/^REC$/)).toBe('false');
    expect(button(/^REC$/).disabled).toBe(true);
    // Auch nach Rückgabe entsteht aus der alten Aufnahme kein Pfad.
    setHolder(true);
    expect(pressed(/^REC$/)).toBe('false');
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('Lock-Verlust während PLAY stoppt die Bewegung', () => {
    openPaths();
    fireEvent.click(button(/^PLAY/));
    act(() => { vi.advanceTimersByTime(200); });
    expect(mocks.track.mock.calls.length).toBeGreaterThan(5);
    setHolder(false);
    mocks.track.mockClear();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(mocks.track).not.toHaveBeenCalled();
  });

  it('fremder Session-Stand beendet PLAY und wird übernommen, ohne zurückzuschreiben', () => {
    openPaths();
    fireEvent.click(button(/^PLAY/));
    mocks.write.mockClear();
    act(() => {
      mocks.holder = false;
      const settings = { enabled: { channel1: false }, recordedPaths: {} };
      mocks.root = settings;
      mocks.listeners.forEach((l) => l(settings));
      vi.advanceTimersByTime(300);
    });
    expect(mocks.write).not.toHaveBeenCalled();
    // Der neue Stand hat keinen Pfad mehr: auch als neuer Halter gibt es nichts abzuspielen.
    setHolder(true);
    expect(button(/^PLAY/).disabled).toBe(true);
  });
});
