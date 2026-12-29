// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ holder: true, write: vi.fn(), saved: vi.fn() }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => mocks.holder,
  readPluginSettings: (_id: string, o?: { section?: string }) => (o?.section ? null : { enabled: { channel1: true } }),
  writePluginSettings: mocks.write, subscribeSpatialSettings: () => () => {},
}));
vi.mock('../src/utils/storage', () => ({ storageGetJson: () => null, storageSetJson: mocks.saved }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {
  getSpatialSetups: () => [{ id: '2.0', label: '2.0' }], setSpatialSetup: vi.fn(), setSpatialMode: vi.fn(), setSpatialPosition: vi.fn(),
  v2LiveSink: { setSpatialTrackPosition: vi.fn() },
} }));
vi.mock('../src/core/clock/MonastryMasterClock', () => ({ masterClock: { getServerOffsetMs: () => 0 } }));

import { SpatialRack } from '../src/components/am/SpatialRack';
import { SpatialLiveVisualizer } from '../src/components/spatial/SpatialLiveVisualizer';
import { DEFAULT_ROOM_SETUP, planRoomLayout } from '../src/core/spatial/v2/roomSetup';

const button = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const openDemo = () => { render(<SpatialRack />); fireEvent.click(button(/Kanal Drops/)); fireEvent.click(screen.getByRole('tab', { name: /Demo/ })); };

beforeEach(() => { mocks.holder = true; mocks.write.mockClear(); mocks.saved.mockClear(); });
afterEach(cleanup);

describe('spatialMONK: Effekt-Tasten im Rack', () => {
  it('Taste startet den Effekt und hält ihn beim zweiten Druck an', () => {
    openDemo();
    fireEvent.click(button(/^Effekt 1:/));
    expect(button(/^Effekt 1:/).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button(/^Effekt 3:/));
    expect(button(/^Effekt 1:/).getAttribute('aria-pressed')).toBe('false');
    expect(button(/^Effekt 3:/).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button(/^Effekt 3:/));
    expect(button(/^Effekt 3:/).getAttribute('aria-pressed')).toBe('false');
  });
  it('eigener Text landet erst nach gültiger Vorschau auf der Taste und im Session-Stand', () => {
    openDemo();
    const type = (value: string) => { fireEvent.change(screen.getByLabelText('Bewegung beschreiben'), { target: { value } }); fireEvent.click(button(/^VORSCHAU$/)); };
    type('nach Jupiter');
    expect(screen.queryByRole('button', { name: /Auf Effekt-Taste 2/ })).toBeNull();
    type('Kreis linksherum 6 Sekunden endlos');
    fireEvent.click(button(/Auf Effekt-Taste 2 legen/));
    expect(button(/^Effekt 2: Kreis linksherum 6 Sekunden endlos$/)).toBeTruthy();
    expect(JSON.stringify(mocks.write.mock.calls)).toContain('Kreis linksherum 6 Sekunden endlos');
  });
  it('ohne Halter sind die Tasten gesperrt', () => {
    mocks.holder = false;
    openDemo();
    for (const i of [1, 2, 3, 4]) expect(button(new RegExp(`^Effekt ${i}:`)).disabled).toBe(true);
  });
});

describe('Live-Fenster per Tastatur', () => {
  it('Pfeiltasten verschieben und merken die Lage, Escape schließt', () => {
    const onClose = vi.fn();
    render(<SpatialLiveVisualizer room={DEFAULT_ROOM_SETUP} layout={planRoomLayout(DEFAULT_ROOM_SETUP)} frame={null} onClose={onClose} />);
    const win = screen.getByRole('dialog'), left = parseInt(win.style.left);
    fireEvent.keyDown(button(/Pfeiltasten verschieben/), { key: 'ArrowRight' });
    expect(parseInt(win.style.left)).toBe(left + 10);
    expect(mocks.saved).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ x: left + 10 }));
    for (let i = 0; i < 200; i++) fireEvent.keyDown(button(/Pfeiltasten verschieben/), { key: 'ArrowLeft', shiftKey: true });
    expect(parseInt(win.style.left)).toBe(0);
    fireEvent.keyDown(win, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
