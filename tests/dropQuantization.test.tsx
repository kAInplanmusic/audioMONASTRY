// @vitest-environment jsdom
// dropMONK: 4-TAKT-Schalter und QUANT bestimmen gemeinsam, wann ein Drop startet.
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));
vi.mock('../src/utils/dropAudioBridge', () => ({ attachDropBridges: () => () => {} }));
vi.mock('../src/utils/pluginSettings', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readPluginSettings: () => m.settings,
  writePluginSettings: () => {},
}));
import { DropProvider, useDropContext } from '../src/context/DropContext';
import { DROP_PROFILES } from '../src/core/drop';
import { dropEngine } from '../src/core/drop/DropEngine';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([
  ['instant', false, 'immediate', 'instant'],
  ['instant', true, 'quantized', 'instant'],
  ['2bar', false, 'immediate', '2bar'],
  ['2bar', true, 'quantized', '2bar'],
])('QUANT %s, 4-TAKT %s → %s (%s)', async (quantization, on, mode, level) => {
  m.settings = { quantization };
  const trigger = vi.spyOn(dropEngine, 'triggerDrop').mockResolvedValue();
  let execute: ReturnType<typeof useDropContext>['executeDrop'];
  const Probe = () => { execute = useDropContext().executeDrop; return null; };
  await act(async () => { render(<DropProvider><Probe /></DropProvider>); });
  await act(async () => { await execute(DROP_PROFILES[0], on); });
  expect(trigger.mock.calls[0].slice(1, 3)).toEqual([mode, level]);
});
