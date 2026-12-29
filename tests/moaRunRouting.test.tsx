// @vitest-environment jsdom
/** aiMONK schaltet Plugins nur bei den Befehlen activate/deactivate um, nicht bei „an“/„aus“ irgendwo im Text. */
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ route: vi.fn(), steps: [] as { pluginId: string; command: string; prompt: string }[] }));
vi.mock('../src/core/pluginAudioRouter', () => ({ routeModuleState: m.route }));
vi.mock('../src/core/ai/MoaHistory', () => ({ moaHistory: { add: vi.fn() } }));
vi.mock('../src/core/ai/MoaAgent', () => ({
  moaAgent: {
    plan: async () => ({ provider: 'brain', steps: m.steps }),
    executePlan: async ({ steps }: { steps: typeof m.steps }) => steps.map((step) => ({ step, pluginId: step.pluginId, handled: true })),
  },
}));
import { useMoaRun } from '../src/components/terminalShared';

it('unterscheidet Befehlsname und Text', async () => {
  const step = (pluginId: string, command: string) => ({ pluginId, command, prompt: '' });
  m.steps = [step('mixer', 'channel(3)'), step('drumsampler', 'pattern_random'), step('voice', 'speak(Das Licht geht aus)'), step('eq', 'activate'), step('dsp', 'deactivate')];
  const { result } = renderHook(() => useMoaRun({ pluginId: 'ai', withRouting: true }));
  await act(async () => { await result.current.run('los'); });
  expect(m.route.mock.calls).toEqual([['eq', 'AUTO_AI'], ['dsp', 'OFF']]);
});
