// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Issue #46: Halterwechsel und fremder Session-Stand während REC und PLAY im spatialMONK. */
type Listener = (settings: Record<string, unknown> | null) => void;
const mocks = vi.hoisted(() => ({
  holder: true, write: vi.fn(), sections: {} as Record<string, unknown>, root: null as unknown,
  listeners: new Set<(settings: Record<string, unknown> | null) => void>(), track: vi.fn(), setup: vi.fn(), mode: vi.fn(),
}));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => mocks.holder,
  readPluginSettings: (_id: string, o?: { section?: string }) => o?.section ? mocks.sections[o.section] ?? null : mocks.root,
  writePluginSettings: mocks.write,
  subscribeSpatialSettings: (l: Listener) => { mocks.listeners.add(l); return () => { mocks.listeners.delete(l); }; },
}));
vi.mock('../src/utils/storage', () => ({ storageGetJson: () => null, storageSetJson: vi.fn() }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {
  getSpatialSetups: () => [{ id: '2.0', label: '2.0' }, { id: '5.1', label: '5.1' }], setSpatialSetup: mocks.setup, setSpatialMode: mocks.mode,
  setSpatialPosition: vi.fn(), v2LiveSink: { setSpatialTrackPosition: mocks.track },
} }));
vi.mock('../src/core/clock/MonastryMasterClock', () => ({ masterClock: { getServerOffsetMs: () => 0 } }));

import { DEFAULT_ROOM_SETUP } from '../src/core/spatial/v2/roomSetup';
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

/** Fremder Session-Stand (Server) kommt an, während dieser Client nicht mehr Halter ist. */
const receive = (root: Record<string, unknown>, position?: { x: number; y: number }) => act(() => {
  mocks.holder = false;
  mocks.root = root;
  if (position) mocks.sections.room = { ...DEFAULT_ROOM_SETUP, sources: { channel1: position } };
  mocks.listeners.forEach((l) => l(root));
  vi.advanceTimersByTime(300);
});
const lastDrop = () => mocks.track.mock.calls.filter(([ch]) => ch === 'channel1').at(-1)?.[1];

beforeEach(() => {
  vi.useFakeTimers(); mocks.holder = true; mocks.sections = {}; mocks.listeners.clear();
  mocks.root = { enabled: { channel1: true }, recordedPaths: { channel1: path } };
  mocks.write.mockClear(); mocks.track.mockClear(); mocks.setup.mockClear(); mocks.mode.mockClear();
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

  it('Session-Stand während PLAY: Bewegung endet auf der neuen Session-Position', () => {
    openPaths();
    fireEvent.click(button(/^PLAY/));
    act(() => { vi.advanceTimersByTime(200); });
    mocks.write.mockClear();
    receive({ enabled: { channel1: true }, recordedPaths: { channel1: path } }, { x: 1.25, y: -0.5 });
    expect(pressed(/^PLAY/)).toBe('false');
    expect(lastDrop()).toEqual({ x: 1.25, y: -0.5 });
    mocks.track.mockClear();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(mocks.track).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('Session-Stand ohne laufende Wiedergabe erreicht die Engine ebenfalls', () => {
    openPaths();
    mocks.write.mockClear();
    receive({ enabled: { channel1: true }, recordedPaths: {} }, { x: -1, y: 1 });
    expect(lastDrop()).toEqual({ x: -1, y: 1 });
    receive({ enabled: { channel1: false }, recordedPaths: {} }, { x: -1, y: 1 });
    expect(lastDrop()).toEqual({ x: 0, y: 0 }); // abgeschaltete Quelle steht in der Mitte
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('neuer Halter übernimmt Raumformat und Modus der Session und überschreibt sie nicht', () => {
    openPaths();
    receive({ setup: '5.1', mode: 'SEPARATION', enabled: { channel1: true }, recordedPaths: {} }, { x: 1, y: 1 });
    expect(mocks.setup).toHaveBeenLastCalledWith('5.1');
    const rebuilds = mocks.setup.mock.calls.length;
    receive({ setup: '5.1', mode: 'SEPARATION', enabled: { channel1: true }, recordedPaths: {} }, { x: 0.5, y: 1 });
    expect(mocks.setup).toHaveBeenCalledTimes(rebuilds); // unverändert: kein Neuaufbau des Busses
    expect(mocks.mode).toHaveBeenLastCalledWith('SEPARATION');
    setHolder(true);
    mocks.write.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: /Objekte/ }));
    fireEvent.click(button(/Drops im Raum aktiv/));
    const root = mocks.write.mock.calls.map((c) => c[1] as Record<string, unknown>).find((v) => 'setup' in v);
    expect(root).toMatchObject({ setup: '5.1', mode: 'SEPARATION', enabled: { channel1: false } });
  });

  it('REC-Stopp nach dem Lock-Verlust, aber vor der nächsten Halterabfrage, legt keinen Pfad ab', () => {
    mocks.root = { enabled: { channel1: true }, recordedPaths: {} };
    openPaths();
    fireEvent.click(button(/^REC$/));
    act(() => { vi.advanceTimersByTime(60); });
    mocks.write.mockClear();
    mocks.holder = false; // die Anzeige weiß es noch nicht
    fireEvent.click(button(/^STOP REC$/));
    setHolder(true);
    expect(button(/^PLAY/).disabled).toBe(true);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('PLAY läuft über den Session-Stand; einmal abgespielt geht die Quelle zurück an ihren Platz', () => {
    openPaths();
    fireEvent.click(button(/^LOOP ON$/));
    mocks.write.mockClear();
    fireEvent.click(button(/^PLAY/));
    const demos = () => mocks.write.mock.calls.filter((c) => (c[2] as { section?: string } | undefined)?.section === 'demo').map((c) => c[1]);
    expect(demos()).toEqual([expect.objectContaining({ kind: 'path', sourceId: 'channel1', endPhase: 1 })]);
    expect(demos()[0]).not.toHaveProperty('path');
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(pressed(/^STOP$/)).toBe('true');
    act(() => { vi.advanceTimersByTime(31_000); });
    expect(demos().at(-1)).toMatchObject({ kind: 'off' });
    expect(pressed(/^PLAY/)).toBe('false');
  });
});
