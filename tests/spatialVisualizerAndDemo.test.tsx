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
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../src/utils/storage', () => ({ storageGetJson: (k: string) => store.get(k) ?? null, storageSetJson: (k: string, v: unknown) => { store.set(k, v); } }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {
  getSpatialSetups: () => [{ id: '2.0', label: '2.0' }], setSpatialSetup: vi.fn(), setSpatialMode: vi.fn(),
  setSpatialPosition: vi.fn(), v2LiveSink: { setSpatialTrackPosition: vi.fn() },
} }));
vi.mock('../src/core/clock/MonastryMasterClock', () => ({ masterClock: { getServerOffsetMs: () => 0 } }));

import { SpatialLiveVisualizer } from '../src/components/spatial/SpatialLiveVisualizer';
import { SpatialRack } from '../src/components/am/SpatialRack';

beforeEach(() => { store.clear(); mocks.holder = true; mocks.write.mockClear(); mocks.sections = {}; mocks.root = null; });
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

describe('Fensterlage', () => {
  const open = () => {
    const room = normalizeRoomSetup({ version: 1, satellites: 12 });
    render(<SpatialLiveVisualizer room={room} layout={planRoomLayout(room)} frame={null} onClose={() => {}} />);
    return screen.getByRole('dialog', { name: 'spatialMONK Live-Visualisierung' });
  };
  it('bleibt als persönliche Vorliebe erhalten und liegt nie außerhalb des Bildschirms', () => {
    const dialog = open();
    fireEvent(dialog.firstElementChild!, new MouseEvent('pointerdown', { bubbles: true, clientX: 30, clientY: 90 }));
    fireEvent(window, new MouseEvent('pointermove', { clientX: 130, clientY: 140 }));
    fireEvent(window, new MouseEvent('pointerup'));
    cleanup();
    expect([open().style.left, screen.getByRole('dialog').style.top]).toEqual(['120px', '130px']);
    expect(mocks.write).not.toHaveBeenCalled();
    cleanup();
    store.set('audiomonastry_spatial_window', { x: 99999, y: 'x' });
    expect(parseInt(open().style.left, 10)).toBeLessThan(window.innerWidth);
    expect(screen.getByRole('dialog').style.top).toBe('80px');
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
  it('Text: erst Vorschau ohne Wirkung, dann ÜBERNEHMEN, dann RÜCKGÄNGIG', () => {
    mocks.root = { enabled: { channel1: true } };
    const before = { version: 1, kind: 'circle', sourceId: 'channel1', periodSec: 8, radius: 0.8, startedAtMs: 5, soloSpeakerId: null };
    mocks.sections.demo = before;
    render(<SpatialRack />);
    openDemo();
    const demoWrites = () => mocks.write.mock.calls.filter((c) => c[2]?.section === 'demo').map((c) => c[1]);
    const type = (value: string) => {
      fireEvent.change(screen.getByRole('textbox', { name: 'Bewegung beschreiben' }), { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'VORSCHAU' }));
    };
    const apply = () => screen.getByRole('button', { name: 'ÜBERNEHMEN' }) as HTMLButtonElement;
    type('nach Jupiter');
    expect(screen.getByTestId('motion-preview').textContent).toContain('nicht erkannt');
    expect(apply().disabled).toBe(true);
    type('von links nach rechts in 5 Sekunden');
    expect(screen.getByTestId('motion-preview').textContent).toContain('5 s · einmal');
    expect(demoWrites()).toEqual([]);
    fireEvent.click(apply());
    expect(demoWrites().at(-1)).toMatchObject({ kind: 'left-right', periodSec: 10, endPhase: 0.5, sourceId: 'channel1' });
    fireEvent.click(screen.getByRole('button', { name: 'RÜCKGÄNGIG' }));
    expect(demoWrites().at(-1)).toEqual(before);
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
