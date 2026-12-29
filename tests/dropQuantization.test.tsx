// @vitest-environment jsdom
// dropMONK: QUANT, LOOP und die Pad-Regler stehen im Plan, den der DJ bekommt.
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

afterEach(cleanup);

const plan = async (settings: Record<string, unknown>) => {
  m.settings = settings;
  let ctx: ReturnType<typeof useDropContext> | undefined;
  const Probe = () => { const c = useDropContext(); React.useEffect(() => { ctx = c; }); return null; };
  await act(async () => { render(<DropProvider><Probe /></DropProvider>); });
  return ctx!.padPlan(DROP_PROFILES[0], 'buildup_0');
};

it.each([['instant', 0], ['1/4', 1], ['1/2', 2], ['1bar', 4], ['2bar', 8], ['4bar', 16]])('QUANT %s → %s Schläge', async (quantization, beats) => {
  expect(await plan({ quantization })).toMatchObject({ kind: 'pad', quantizeBeats: beats, loop: false });
});

it('LOOP, PITCH, Pegel und Länge aus der Session gehen in den Plan', async () => {
  expect(await plan({ quantization: '1bar', loopState: { enabled: true }, padParameters: { buildup_0: { pitch: -5, level: 0.5, length: 2 } } }))
    .toMatchObject({ loop: true, pitch: -5, level: 0.5, length: 2 });
});

it('gleiches Pad, gleicher Startwert: Vorhören und Main klingen gleich', async () => {
  const a = await plan({ quantization: '1bar' }); cleanup();
  expect(await plan({ quantization: '1bar' })).toEqual(a);
});
