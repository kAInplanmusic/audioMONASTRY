// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeRoomSetup, planRoomLayout } from '../src/core/spatial/v2/roomSetup';

const mocks = vi.hoisted(() => ({ holder: true, write: vi.fn(), sections: {} as Record<string, unknown>, root: null as unknown }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => mocks.holder,
  readPluginSettings: (_id: string, o?: { section?: string }) => o?.section ? mocks.sections[o.section] ?? null : mocks.root,
  writePluginSettings: mocks.write,
  subscribeSpatialSettings: () => () => {},
}));
vi.mock('../src/utils/storage', () => ({ storageGetJson: () => null, storageSetJson: vi.fn() }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {
  getSpatialSetups: () => [{ id: '2.0', label: '2.0' }], setSpatialSetup: vi.fn(), setSpatialMode: vi.fn(),
  setSpatialPosition: vi.fn(), v2LiveSink: { setSpatialTrackPosition: vi.fn() },
} }));
vi.mock('../src/core/clock/MonastryMasterClock', () => ({ masterClock: { getServerOffsetMs: () => 0 } }));

import { SpatialLiveVisualizer } from '../src/components/spatial/SpatialLiveVisualizer';
import { SpatialRack } from '../src/components/am/SpatialRack';

beforeEach(() => { mocks.holder = true; mocks.write.mockClear(); mocks.sections = {}; mocks.root = null; });
afterEach(cleanup);

describe('VISUALISIEREN', () => {
  it.each([[4, 12], [12, 4]])('korrigierte Positionen, IDs, Anker, Subs, Hörer, Quelle bei %s×%s m', (w, d) => {
    const room = normalizeRoomSetup({ version: 1, widthM: w, depthM: d, satellites: 12, subs: 2,
      anchors: { enabled: true, left: { x: -1, y: d / 2 }, right: { x: 1, y: d / 2 } },
      overrides: { 'front-1': { x: 0.5, y: 0.5, locked: true } }, deviceMap: { L: 0 } });
    const layout = planRoomLayout(room);
    render(<SpatialLiveVisualizer room={room} layout={layout} frame={null}
      sources={[{ id: 'channel1', name: 'Drops', positionM: { x: 1, y: -1 }, moving: true }]} onClose={() => {}} />);
    const rect = screen.getByTestId('vis-room');
    expect(Number(rect.getAttribute('width')) / Number(rect.getAttribute('height'))).toBeCloseTo(w / d);
    expect(screen.getByTestId('vis-speaker-L').getAttribute('data-kind')).toBe('anchor');
    expect(screen.getByTestId('vis-speaker-R').textContent).toContain('R');
    const edited = layout.speakers.find((s) => s.id === 'front-1');
    if (edited) {
      const c = screen.getByTestId('vis-speaker-front-1').querySelector('circle')!;
      const scale = Math.min(300 / w, 300 / d);
      expect(Number(c.getAttribute('cx'))).toBeCloseTo(20 + (0.5 / w + 0.5) * w * scale);
    }
    expect(layout.speakers.filter((s) => s.role === 'subwoofer').every((s) =>
      screen.getByTestId(`vis-speaker-${s.id}`).getAttribute('data-kind') === 'sub')).toBe(true);
    expect(screen.getByTestId('vis-listener')).toBeTruthy();
    expect(screen.getByTestId('vis-source-channel1').getAttribute('data-moving')).toBe('true');
    // Nur L ist zugeordnet → alle anderen markiert ungültig.
    expect(screen.getByTestId('vis-speaker-L').getAttribute('data-invalid')).toBe('false');
    expect(screen.getByTestId('vis-speaker-R').getAttribute('data-invalid')).toBe('true');
  });
});

describe('Demo-Steuerung im Rack', () => {
  const openDemo = () => {
    fireEvent.click(screen.getByRole('button', { name: /Kanal Drops/ }));
    fireEvent.click(screen.getByRole('tab', { name: 'Demo' }));
  };
  it('Halter startet KREIS: Stand geht in den Session-Abschnitt demo', () => {
    mocks.root = { enabled: { channel1: true } };
    render(<SpatialRack />);
    openDemo();
    fireEvent.click(screen.getByRole('button', { name: 'KREIS' }));
    const demoWrite = mocks.write.mock.calls.find((c) => c[2]?.section === 'demo');
    expect(demoWrite?.[1]).toMatchObject({ kind: 'circle', sourceId: 'channel1' });
  });
  it('Nicht-Halter kann keine Demo starten', () => {
    mocks.holder = false;
    mocks.root = { enabled: { channel1: true } };
    render(<SpatialRack />);
    openDemo();
    const btn = screen.getByRole('button', { name: 'KREIS' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it('alte objects werden beim Halter nach room.sources migriert', () => {
    mocks.root = { objects: { channel1: { x: 1, y: 0, on: true } } };
    render(<SpatialRack />);
    const roomWrite = mocks.write.mock.calls.find((c) => c[2]?.section === 'room');
    expect(roomWrite?.[1].sources.channel1).toEqual({ x: 4, y: 0 });
    const full = mocks.write.mock.calls.find((c) => !c[2]);
    expect(full?.[1].objects).toBeUndefined();
    expect(full?.[1].enabled.channel1).toBe(true);
  });
});
