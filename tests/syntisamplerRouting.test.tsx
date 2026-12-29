// @vitest-environment jsdom
// syntisamplerMONK: MPC-Pads, Sampler-Pads und Synth-Ziel erreichen den eigenen Bus des Plugins
// (`SOURCE_CHANNEL.syntisampler`) – nur den liefert ein Halter ohne Mixer in den Hauptmix.
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_CHANNEL } from '../src/plugins/sourceChannels';

const m = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  step: null as ((s: number) => void) | null,
  own: new Set<string>(['channel4']),
  engine: {} as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: false, lockedBy: null } }) }));
vi.mock('../src/context/SampleContext', () => ({
  useSamples: () => ({ samples: [], addSample: () => {}, pendingSample: null, setPendingSample: () => {}, takeoverRequest: null, clearTakeoverRequest: () => {} }),
}));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me' } }));
vi.mock('../src/utils/pluginSettings', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readPluginSettings: (_id: string, o?: { section?: string }) => m.settings[o?.section ?? ''] ?? null,
  writePluginSettings: () => {},
}));
vi.mock('../src/audio/wasm/WasmPluginHost', () => ({
  WasmPluginHost: class { loadPlugin() { return Promise.reject(new Error('kein wasm')); } setParameter() {} dispose() {} },
}));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => [{ url: 'blob:titel', name: 'Titel' }] }));
vi.mock('../src/utils/audioAnalyzer', () => ({ analyzeMusic: async () => null }));
vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: new Proxy(m.engine, {
    get: (t, name: string) => {
      if (name === 'addStepListener') return (f: (s: number) => void) => { m.step = f; return () => {}; };
      if (name === 'canLoadTrack') return (track: string) => m.own.has(track);
      if (name === 'isTitleTrack') return () => false;
      if (name === 'getTrackSampleUrl') return () => null;
      return (t[name] ??= vi.fn(async () => undefined));
    },
  }),
}));
import { McpTerminal } from '../src/components/McpTerminal';
import { SamplerTerminal } from '../src/components/SamplerTerminal';
import { SynthesizerTerminal } from '../src/components/SynthesizerTerminal';

const calls = (name: string) => m.engine[name]?.mock.calls ?? [];
afterEach(() => { cleanup(); m.settings = {}; for (const f of Object.values(m.engine)) f.mockClear(); });

describe('syntisamplerMONK spielt auf seinem eigenen Bus', () => {
  it('MPC: Pads mit und ohne Klang, auch vom Sequencer', async () => {
    const audio = vi.fn();
    vi.stubGlobal('Audio', audio);
    m.settings = { mpc: { padSamples: { 0: { name: 'Kick', url: 'blob:kick' } }, patterns: { 'A:0': [false, true] } } };
    render(<McpTerminal />);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Pad 1: Kick' }), { clientY: 0 });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Pad 2' }), { clientY: 0 });
    expect(calls('playPadSample')).toEqual([[SOURCE_CHANNEL.syntisampler, 'blob:kick', expect.any(Number)]]);
    expect(calls('triggerEvent')).toEqual([[SOURCE_CHANNEL.syntisampler, expect.any(Number)]]);
    // Kein eigenes <audio>: das liefe an Main, Kanalzug und Monitorwahl vorbei.
    expect(audio).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('Sampler: ohne Mixer spielen alle Pads auf dem eigenen Bus', async () => {
    render(<SamplerTerminal />);
    fireEvent.click(screen.getByRole('button', { name: /^Pad 2:/ }));
    await act(async () => { fireEvent.change(screen.getByLabelText('Musik auf Pad laden'), { target: { value: 'blob:titel' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Pad 2:/ })); });
    expect(calls('triggerEvent').map((c) => c[0])).toEqual([SOURCE_CHANNEL.syntisampler]);
    expect(new Set(calls('loadTrackSample').map((c) => c[0]))).toEqual(new Set([SOURCE_CHANNEL.syntisampler]));
  });

  it('Synth: das gewählte Ziel gilt für Vorhören und Sequencer', () => {
    m.settings = { synth: { targetChannel: 'channel6', seq: [0, 330, ...Array(14).fill(0)] } };
    render(<SynthesizerTerminal />);
    fireEvent.click(screen.getAllByTitle(/vorhören$/)[0]);
    expect(calls('previewSynthesizedSample').map((c) => c[1])).toEqual(['channel6']);
    act(() => { m.step?.(1); });
    expect(calls('noteOnWorklet')).toEqual([[330, 0.7, 'saw', 'channel6']]);
  });
});
