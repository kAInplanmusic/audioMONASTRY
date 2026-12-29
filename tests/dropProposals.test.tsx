// @vitest-environment jsdom
/** dropMONK: Vorschläge entstehen von selbst aus dem Pult – nur beim Halter, nur wenn etwas läuft. */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DropPlan, HandoffEntry } from '../src/core/session/djHandoff';

const h = vi.hoisted(() => ({
  holder: true, state: { entries: [], desk: null } as { entries: unknown[]; desk: unknown }, facts: {} as Record<string, unknown>,
  propose: vi.fn(), withdraw: vi.fn(async () => ({ ok: true })), ctx: { autoDrops: true, setAutoDrops: vi.fn() },
}));
vi.mock('../src/utils/djHandoffClient', () => ({ useDjHandoff: () => h.state, proposeDrop: h.propose, withdrawDrop: h.withdraw }));
vi.mock('../src/utils/pluginSettings', () => ({ isPluginSettingsHolder: () => h.holder }));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => ({ samples: [] }) }));
vi.mock('../src/context/DropContext', () => ({ useDropContext: () => h.ctx }));
vi.mock('../src/data/musicCatalog', () => ({ loadMusicCatalog: async () => [] }));
vi.mock('../src/utils/audioAnalyzer', () => ({ readStoredAnalysis: (u: string) => h.facts[u] ?? null, analyzeMusic: vi.fn(async () => null) }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: { getBpm: () => 128, stopPreview: vi.fn() } }));
vi.mock('../src/components/ForDjList', () => ({ handoffStatusText: (e: HandoffEntry) => `${e.status}: ${e.reason ?? ''}`, previewEntry: vi.fn() }));
import { DropProposals } from '../src/components/DropProposals';
import { requestDrop } from '../src/core/drop/dropRequests';

const facts = (bpm: number) => ({ bpm, bpmConfidence: 1, key: 'Am', camelot: '8A', energy: 0.7, danceability: 0.7, loudness: -10, duration: 300, flux: 0.3, beats: Array.from({ length: 600 }, (_, i) => (i * 60) / bpm), peaks: Array.from({ length: 200 }, () => 160) });
const title = (channel: number, url: string, playing: boolean) => ({ channel, url, name: url, playing, position: 60, rate: 1 });
const desk = (...titles: unknown[]) => ({ by: 'dj', at: 0, bpm: 128, titles });

beforeEach(() => {
  vi.useFakeTimers(); h.holder = true; h.facts = { '/a.mp3': facts(128), '/b.mp3': facts(126) };
  h.state = { entries: [], desk: desk(title(0, '/a.mp3', true), title(1, '/b.mp3', false)) };
  h.propose.mockReset(); h.propose.mockImplementation(async (d: object) => ({ entry: d }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('Vorschläge von selbst', () => {
  it('mehrere verschiedene, beide Arten, immer für den laufenden Titel', async () => {
    render(<DropProposals />); await flush();
    const plans = h.propose.mock.calls.map((c) => (c[0] as { plan: DropPlan }).plan);
    expect(plans.length).toBeGreaterThanOrEqual(3);
    expect(new Set(plans.map((p) => p.kind))).toEqual(new Set(['split', 'overlay']));
    expect(new Set(plans.map((p) => JSON.stringify(p))).size).toBe(plans.length);
    for (const p of plans) if ('target' in p) expect(p.target).toMatchObject({ channel: 0, url: '/a.mp3' });
    expect(plans.find((p) => p.kind === 'overlay')).toMatchObject({ source: { url: '/b.mp3' } });
  });

  it('wer dropMONK nicht hält, schlägt nichts vor; ohne laufenden Titel kommt ein klarer Hinweis', async () => {
    h.holder = false; render(<DropProposals />); await flush(30_000);
    expect(h.propose).not.toHaveBeenCalled();
    cleanup(); h.holder = true; h.state = { entries: [], desk: desk(title(0, '/a.mp3', false)) };
    render(<DropProposals />); await flush(30_000);
    expect(h.propose).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('kein Titel');
  });

  it('solange einer offen ist, kommt keine neue Runde; Verfallenes steht mit Grund da', async () => {
    const e = { id: '1', origin: 'drop', title: 'T', detail: 'd', by: 'x', at: 0, plan: { kind: 'split' } };
    h.state = { ...h.state, entries: [{ ...e, status: 'open' }, { ...e, id: '2', status: 'expired', reason: 'Titel gewechselt' }] };
    render(<DropProposals />); await flush(60_000);
    expect(h.propose).not.toHaveBeenCalled();
    expect(screen.getByText(/Titel gewechselt/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Neue Vorschläge' })); await flush();
    expect(h.withdraw.mock.calls).toEqual([['1']]);
    expect(h.propose).toHaveBeenCalled();
  });

  it('ein Befehl mit unbekannter Spur nennt den Grund', async () => {
    render(<DropProposals />); await flush();
    await expect(requestDrop({ kind: 'auto', query: 'gibt es nicht' })).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('nicht in der Bibliothek') });
    await expect(requestDrop({ kind: 'audio', url: '/x.wav', name: 'X' })).resolves.toEqual({ ok: true, proposed: 1 });
  });
});
