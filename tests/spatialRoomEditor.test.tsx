// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ holder: true, write: vi.fn(), stored: null as unknown }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => mocks.holder,
  readPluginSettings: () => mocks.stored,
  writePluginSettings: mocks.write,
  subscribeSpatialSettings: () => () => {},
}));
vi.mock('../src/utils/storage', () => ({ storageGetJson: () => null, storageSetJson: vi.fn() }));

import { SpatialRoomEditor } from '../src/components/spatial/SpatialRoomEditor';

beforeEach(() => { mocks.holder = true; mocks.write.mockClear(); mocks.stored = null; });
afterEach(cleanup);

const open = () => fireEvent.click(screen.getByRole('button', { name: /Raum & LS Setup/i }));

it('Halter plant 4×12 m mit 32 Satelliten und schreibt in den Session-Abschnitt room', () => {
  render(<SpatialRoomEditor />);
  open();
  fireEvent.change(screen.getByRole('spinbutton', { name: /Breite/ }), { target: { value: '4' } });
  fireEvent.change(screen.getByRole('spinbutton', { name: /Tiefe/ }), { target: { value: '12' } });
  const counts = screen.getByRole('combobox', { name: 'Satelliten' });
  expect(within(counts).getAllByRole('option').map((o) => o.getAttribute('value'))).toEqual(['12', '16', '24', '32']);
  fireEvent.change(counts, { target: { value: '32' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Separate Subwoofer' }), { target: { value: '2' } });
  const outline = screen.getByRole('img', { name: /4 mal 12 Meter, 32 Satelliten/ }).querySelector('rect');
  expect(Number(outline?.getAttribute('width')) / Number(outline?.getAttribute('height'))).toBeCloseTo(1 / 3);
  expect(screen.getByText(/34 diskrete Ausgänge/)).toBeTruthy();
  const last = mocks.write.mock.calls.at(-1)!;
  expect(last[0]).toBe('spatial');
  expect(last[2]).toEqual({ section: 'room' });
  expect(last[1]).toMatchObject({ version: 1, widthM: 4, depthM: 12, satellites: 32, subs: 2 });
});

it('Mindestabstand wird sichtbar gewarnt', () => {
  mocks.stored = { version: 1, widthM: 8, depthM: 8, satellites: 12, subs: 0,
    overrides: { 'front-1': { x: -2, y: 4, locked: false }, 'front-2': { x: -1.9, y: 4, locked: true } } };
  render(<SpatialRoomEditor />);
  open();
  expect(screen.getByRole('alert').textContent).toMatch(/front-1 und front-2 nur 0\.10 m/);
});

it('Nicht-Halter kann nichts schreiben', () => {
  mocks.holder = false;
  render(<SpatialRoomEditor disabled />);
  open();
  const width = screen.getByRole('spinbutton', { name: /Breite/ }) as HTMLInputElement;
  expect(width.disabled).toBe(true);
  fireEvent.change(width, { target: { value: '5' } });
  fireEvent.click(screen.getByRole('button', { name: 'RESET' }));
  expect(mocks.write).not.toHaveBeenCalled();
});

it('ohne Halterstatus schreibt auch ein nicht gesperrtes Terminal nicht', () => {
  mocks.holder = false;
  render(<SpatialRoomEditor />);
  open();
  fireEvent.change(screen.getByRole('spinbutton', { name: /Breite/ }), { target: { value: '5' } });
  expect(mocks.write).not.toHaveBeenCalled();
  expect((screen.getByRole('spinbutton', { name: /Breite/ }) as HTMLInputElement).value).toBe('8');
});
