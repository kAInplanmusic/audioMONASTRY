// @vitest-environment jsdom
/** AM-07: ein altes Raum-Setup (quadratisch, 18 Kanäle) bleibt unverändert, bis der Halter die neue Kanalzahl bestätigt. */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ holder: true, root: null as Record<string, unknown> | null, legacy: null as unknown }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => mocks.holder,
  readPluginSettings: (_id: string, o?: { section?: string }) => o?.section ? mocks.root?.[o.section] ?? null : mocks.root,
  writePluginSettings: (_id: string, value: Record<string, unknown>, o?: { section?: string }) => {
    mocks.root = o?.section ? { ...mocks.root, [o.section]: value } : value;
  },
  subscribeSpatialSettings: () => () => {},
}));
vi.mock('../src/utils/storage', () => ({
  storageGetJson: (key: string) => key === 'spatialmonk-v2-xy-room-ui' ? mocks.legacy : null, storageSetJson: vi.fn(),
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {
  getSpatialSetups: () => [{ id: '2.0', label: '2.0' }], setSpatialSetup: vi.fn(), setSpatialMode: vi.fn(),
  setSpatialPosition: vi.fn(), v2LiveSink: { setSpatialTrackPosition: vi.fn() },
} }));
vi.mock('../src/core/clock/MonastryMasterClock', () => ({ masterClock: { getServerOffsetMs: () => 0 } }));

import { SpatialRack } from '../src/components/am/SpatialRack';

const notice = () => screen.queryByRole('status', { name: 'Altes Raum-Setup' });
const confirm = () => screen.queryByRole('button', { name: 'ALS CLUB-SETUP SPEICHERN' });
const objects = { channel1: { x: 0.5, y: 0, on: true } };

beforeEach(() => {
  mocks.holder = true;
  mocks.legacy = { sideM: 6, satellites: 18, subs: 1, speakerOverrides: { 'sat-01': { x: 1, y: 1 } } };
  mocks.root = { setup: '2.0', mode: 'ON_TOP', objects };
});
afterEach(cleanup);

it('öffnen und bearbeiten speichert den Raum nicht; alte Daten bleiben erhalten', () => {
  render(<SpatialRack />);
  expect(notice()?.textContent).toMatch(/quadratisch, 18 Kanäle/);
  expect(notice()?.textContent).toMatch(/16 Kanäle \+ 1 Sub auf 6 × 6 m/);
  expect(notice()?.textContent).toMatch(/Ausgänge danach neu zuordnen/);
  fireEvent.click(screen.getByRole('button', { name: /Drops im Raum aktiv/ }));
  expect(mocks.root?.room).toBeUndefined();
  expect(mocks.root?.objects).toEqual(objects);
});

it('nach der Bestätigung liegt das neue Club-Setup in der Session und der Hinweis verschwindet', () => {
  render(<SpatialRack />);
  act(() => { fireEvent.click(confirm()!); });
  expect(mocks.root?.room).toMatchObject({ satellites: 16, subs: 1, widthM: 6, depthM: 6,
    sources: { channel1: { x: 1.5, y: 0 } }, importedSpeakers: [{ id: 'sat-01' }] });
  expect(notice()).toBeNull();
});

it('Nicht-Halter sehen den Hinweis, können aber nicht bestätigen', () => {
  mocks.holder = false;
  render(<SpatialRack />);
  expect(notice()).not.toBeNull();
  expect(confirm()).toBeNull();
});

it('ohne altes Setup gibt es keinen Hinweis', () => {
  mocks.legacy = null;
  render(<SpatialRack />);
  expect(notice()).toBeNull();
  expect(mocks.root?.room).toBeDefined(); // alte `objects` werden wie bisher übernommen
});
