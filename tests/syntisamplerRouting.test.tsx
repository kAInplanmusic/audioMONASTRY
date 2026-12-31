// @vitest-environment jsdom
/**
 * syntisamplerMONK von der Oberfläche bis zum Klang: echter Session-Speicher,
 * echte Brücke, echter Klangerzeuger. Alles läuft über den einen Klangerzeuger
 * auf dem eigenen Quellkanal – kein eigenes <audio>, kein Ziel auf fremden Bussen.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  holder: true,
  samples: {
    samples: [] as unknown[], addSample: vi.fn(), pendingSample: null as unknown, setPendingSample: vi.fn(),
    takeoverRequest: null as unknown, clearTakeoverRequest: vi.fn(),
  },
  grants: {} as Record<string, unknown>,
}));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: false, lockedBy: null } }) }));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => m.samples }));
vi.mock('../src/utils/WebRTCManager', () => ({
  webRTCManager: {
    userId: 'me', delegationProof: () => null, sendPluginSettings: () => {},
    onConnectionState: () => () => {}, subscribeDelegations: () => () => {}, getDelegations: () => m.grants,
  },
}));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => [{ url: 'blob:titel', name: 'Titel' }] }));
vi.mock('../src/utils/audioAnalyzer', () => ({ analyzeMusic: async () => null }));
vi.mock('../src/utils/audioEngine', async () => ({ audioEngine: (await import('./syntiEngineFake')).engine }));

import type { ControlEvent } from '../src/core/interfaces';
import { controlHub } from '../src/core/hardware/ControlHub';
import { patchToDx7Sysex } from '../src/core/instrument/dx7Sysex';
import { DX7_PRESETS } from '../src/core/instrument/dx7Presets';
import { closeBigView, openBigView, setOwnBigViews } from '../src/hooks/useBigView';
import { SyntiSamplerTerminal } from '../src/components/SyntiSamplerTerminal';
import { useSyntiSession } from '../src/hooks/useSyntiSession';
import { readPluginSettings, setPluginSettingsHolderCheck, writePluginSettings } from '../src/utils/pluginSettings';
import { loadDx7Bank, readSyntiSection, selectMpcPad } from '../src/utils/syntiSession';
import { engine, level, ofKind, pitchOf, posted, renderOut, resetEngine, rights, sounds, SR, tone } from './syntiEngineFake';

/** Angeschlossene Tastatur am echten ControlHub. */
const adapter = { emit: (_ev: ControlEvent): void => {} };
controlHub.register({
  onControl: () => {}, connect: async () => {}, disconnect: () => {},
  onControlEvent: (cb: (ev: ControlEvent) => void) => { adapter.emit = cb; },
} as unknown as Parameters<typeof controlHub.register>[0]);

function App({ mode = 'PRO', lockedBy = 'me', open = true }: { mode?: string; lockedBy?: string; open?: boolean }) {
  useSyntiSession(true, mode, { active: true, lockedBy });
  return open ? <SyntiSamplerTerminal /> : null;
}
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => { setTimeout(r, 0); }); }); };
const open = async (tab: 'SYNTH' | 'SAMPLE' | 'MPC', props: Parameters<typeof App>[0] = {}) => {
  const view = render(<App {...props} />);
  await settle();
  fireEvent.click(screen.getByRole('tab', { name: tab }));
  await settle();
  return view;
};
const set = (section: string, value: object) => writePluginSettings('syntisampler', value, { section });
const stepsOn = (...on: number[]) => Array.from({ length: 16 }, (_, i) => on.includes(i));
/** Reiner Sinus: eine Schicht ohne Filter, ohne Effekte. */
const SINE = { layers: [{ source: 'va', shape: 0, filter: 0, vel: 0, aA: 0.001, aS: 1, aR: 0.02 }], reverb: 0, chorus: 0, delay: 0 };

beforeEach(() => {
  m.holder = true; m.grants = {};
  setPluginSettingsHolderCheck(() => m.holder);
  for (const s of ['synth', 'sampler', 'mpc']) writePluginSettings('syntisampler', {}, { section: s });
  resetEngine();
  selectMpcPad(0);
  m.samples.takeoverRequest = null;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('syntisamplerMONK spielt auf seinem eigenen Bus', () => {
  it('MPC: Pads mit und ohne Klang; das Muster aller Pads läuft', async () => {
    const audio = vi.fn();
    vi.stubGlobal('Audio', audio);
    sounds.set('blob:kick', tone(200, 0.05));
    set('mpc', { padSamples: { 0: { name: 'Kick', url: 'blob:kick' } }, patterns: { 'A:0': stepsOn(0), 'A:4': stepsOn(1) } });
    await open('MPC');
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Pad 1: Kick' }));
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Pad 2' }));
    await settle();
    expect(ofKind('pad').map((p) => p.slot)).toEqual([32]);
    expect(ofKind('note').map((n) => n.note)).toEqual([49]);
    expect(level(renderOut(0.05))).toBeGreaterThan(0.01);
    renderOut(8);
    // Pad 1 (Klang) auf Schritt 1, Pad 5 (Synth) auf Schritt 2.
    const x = renderOut(0.25, { steps: 2 });
    expect(level(x, 0, 2400)).toBeGreaterThan(0.01);
    expect(level(x, 6100, 11000)).toBeGreaterThan(0.01);
    // Kein eigenes <audio>: das liefe an Main, Kanalzug und Monitorwahl vorbei.
    expect(audio).not.toHaveBeenCalled();
  });

  it('Großansicht: Bereich wechseln, Pads spielen und Schritte setzen schreibt denselben Stand', async () => {
    await open('SYNTH');
    act(() => { setOwnBigViews(['syntisampler']); openBigView('syntisampler'); });
    const big = () => within(screen.getByRole('dialog', { name: 'syntisamplerMONK groß' }));
    const key = big().getByRole('button', { name: 'Note E3' });
    fireEvent.pointerDown(key, { pointerId: 1 });
    fireEvent.pointerUp(key, { pointerId: 1 });
    await settle();
    expect(ofKind('note').map((n) => n.note)).toContain(52);
    // Die zuletzt gespielte Note liegt danach auf dem Schritt.
    fireEvent.click(big().getByRole('button', { name: 'Step 5' }));
    expect(readSyntiSection('synth').notes[4]).toBe(52);
    fireEvent.click(big().getByRole('button', { name: 'Sample' }));
    expect((big().getByRole('button', { name: 'Step 5' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerDown(big().getByRole('button', { name: 'Pad 3' }));
    fireEvent.click(big().getByRole('button', { name: 'Step 2' }));
    expect(readSyntiSection('sampler').seqs['A:2'][1]).toBe(true);
    fireEvent.click(big().getByRole('button', { name: 'MPC' }));
    fireEvent.click(big().getByRole('button', { name: 'B' }));
    fireEvent.click(big().getByRole('button', { name: 'Step 9' }));
    expect(readSyntiSection('mpc').patterns['B:0'][8]).toBe(true);
    act(() => { closeBigView(); });
    expect(screen.getByRole('tab', { name: 'MPC' }).getAttribute('aria-selected')).toBe('true');
  });

  it('Sampler: Klang laden, hören, REVERSE und Muster – der Klang ist vor dem ersten Schlag da', async () => {
    // Leise → laut: rückwärts ist der Anfang laut.
    sounds.set('blob:titel', tone(300, 0.2).map((v, i) => v * (i / 9600)));
    await open('SAMPLE');
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Pad 2:/ }));
    fireEvent.change(screen.getByLabelText('Klang auf Pad laden'), { target: { value: 'blob:titel' } });
    await settle();
    expect(ofKind('sample').map((s) => s.id)).toContain('blob:titel');
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Pad 2: Titel/ }));
    const forward = renderOut(0.3);
    expect(level(forward, 7200, 9600)).toBeGreaterThan(2 * level(forward, 0, 2400));
    fireEvent.click(screen.getByRole('button', { name: 'REVERSE' }));
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Pad 2: Titel/ }));
    const backward = renderOut(0.3);
    expect(level(backward, 0, 2400)).toBeGreaterThan(2 * level(backward, 7200, 9600));
    fireEvent.click(screen.getByRole('button', { name: 'Pad 2 Step 2', pressed: false }));
    const seq = renderOut(0.4, { steps: 3 });
    expect(level(seq, 0, 6000)).toBe(0);
    expect(level(seq, 6000, 12000)).toBeGreaterThan(0.05);
  });

  it('SLICE verteilt vier Teile auf vier Pads; jedes Pad spielt seinen Teil', async () => {
    const x = new Float32Array(SR);
    [220, 330, 440, 550].forEach((hz, k) => x.set(tone(hz, 0.25), k * 12000));
    sounds.set('blob:titel', x);
    set('sampler', { pads: { A: [{ url: 'blob:titel', name: 'Titel' }], B: [] } });
    await open('SAMPLE');
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Pad 1:/ }));
    fireEvent.change(screen.getByLabelText('Slice-Art'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'SLICE' }));
    await settle();
    expect(readSyntiSection('sampler').pads.A.slice(0, 4).map((p) => [p.start, p.end])).toEqual([[0, 0.25], [0.25, 0.5], [0.5, 0.75], [0.75, 1]]);
    renderOut(1.2);
    for (const [pad, hz] of [[1, 220], [2, 330], [3, 440], [4, 550]]) {
      fireEvent.pointerDown(screen.getByRole('button', { name: new RegExp(`^Pad ${pad}: Titel · ${pad}`) }));
      expect(pitchOf(renderOut(0.3), 1200, 10800)).toBeCloseTo(hz, 0);
    }
  });

  it('Pads mit Klang einer Controller-Note: Slices liegen ab Note 36, Tasten spielen den Synth – nur beim Halter', async () => {
    sounds.set('blob:titel', tone(500, 0.2));
    set('sampler', { pads: { A: [{}, { url: 'blob:titel', name: 'Titel' }], B: [] } });
    set('synth', { patch: SINE });
    await open('SAMPLE');
    const send = (messageType: 'noteOn' | 'noteOff', parameter: number, value: number) => act(() => adapter.emit({
      sourceDevice: 'keys', sourceProtocol: 'midi', channel: 1, parameter, value, resolution: 127, messageType, timestamp: 0,
    }));
    send('noteOn', 37, 127);
    expect(pitchOf(renderOut(0.1), 480, 4500)).toBeCloseTo(500, 0);
    fireEvent.click(screen.getByRole('tab', { name: 'SYNTH' }));
    renderOut(0.3);
    send('noteOn', 69, 100);
    await settle();
    expect(pitchOf(renderOut(0.2), 2400, 9000)).toBeCloseTo(440, 0);
    send('noteOff', 69, 0);
    renderOut(0.3);
    expect(level(renderOut(0.1))).toBe(0);
    m.holder = false;
    send('noteOn', 69, 100);
    expect(level(renderOut(0.1))).toBe(0);
  });

  it('Synth: Klaviatur spielt die Note, Loslassen beendet sie; Notenmuster läuft', async () => {
    set('synth', { patch: SINE, notes: [0, 69, ...Array(14).fill(0)] });
    await open('SYNTH');
    const key = screen.getByRole('button', { name: 'Note C3' });
    fireEvent.pointerDown(key, { pointerId: 1 });
    await settle();
    expect(pitchOf(renderOut(0.3), 2400, 14000)).toBeCloseTo(130.8, 0);
    fireEvent.pointerUp(key, { pointerId: 1 });
    renderOut(0.3);
    expect(level(renderOut(0.1))).toBe(0);
    const x = renderOut(0.4, { steps: 3 });
    expect(level(x, 0, 6000)).toBe(0);
    expect(pitchOf(x, 6600, 10000)).toBeCloseTo(440, 0);
  });

  it('jeder Regler der Schicht und der Effekte schreibt in den Stand; verborgen ist, was nicht wirkt', async () => {
    set('synth', { patch: SINE });
    await open('SYNTH');
    // Ohne Filter kein Cutoff, ohne Hall keine Raumgröße.
    expect(screen.queryByRole('slider', { name: /^Eckfrequenz/ })).toBeNull();
    expect(screen.queryByRole('slider', { name: /Raum/i })).toBeNull();
    fireEvent.change(screen.getByLabelText('Filterart'), { target: { value: '1' } });
    const cutoff = screen.getByRole('slider', { name: /^Eckfrequenz/ });
    const before = readSyntiSection('synth').patch.layers[0].cutoff;
    fireEvent.keyDown(cutoff, { key: 'ArrowDown' });
    expect(readSyntiSection('synth').patch.layers[0].cutoff).toBeLessThan(before);
    // Quelle Granular: ihre Regler erscheinen, Wellenform verschwindet.
    fireEvent.click(within(screen.getByRole('group', { name: 'Klangquelle' })).getByRole('button', { name: 'GRANULAR' }));
    expect(screen.getByRole('button', { name: 'EINFRIEREN' })).toBeTruthy();
    expect(screen.queryByLabelText('Wellenform')).toBeNull();
  });

  it('DX7-Bank: laden, im Stand behalten, Klang wählen – ohne Halterschaft abgelehnt', async () => {
    const bytes = new Uint8Array(DX7_PRESETS.slice(0, 3).flatMap((p) => [...patchToDx7Sysex(p)]));
    m.holder = false;
    expect(() => loadDx7Bank('Eigene.syx', bytes)).toThrow(/übernehmen/);
    m.holder = true;
    await open('SYNTH');
    act(() => { expect(loadDx7Bank('Eigene.syx', bytes)).toBe('3 Klänge geladen.'); });
    expect(screen.getByRole('option', { name: new RegExp(`^3 ${DX7_PRESETS[2].name}`) })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('DX7-Klang'), { target: { value: 'b2' } });
    expect(readSyntiSection('synth').patch.layers.find((l) => l.source === 'fm')?.fmPatch?.algorithm).toBe(DX7_PRESETS[2].algorithm);
    expect(readSyntiSection('synth').bank?.name).toBe('Eigene');
  });
});

describe('Wer spielt', () => {
  it('Muster laufen beim Halter auch mit geschlossenem Fenster und enden, wenn er abgibt', async () => {
    set('synth', { patch: SINE, notes: Array(16).fill(60) });
    const view = render(<App open={false} />);
    await settle();
    expect(level(renderOut(0.3, { steps: 2 }))).toBeGreaterThan(0.05);
    view.rerender(<App open={false} mode="OFF" />);
    await settle();
    renderOut(0.1);
    expect(level(renderOut(0.5, { steps: 4 }))).toBe(0);
  });

  it('Fremder Halter: Oberfläche folgt, dieses Gerät spielt nichts', async () => {
    set('synth', { patch: SINE, notes: Array(16).fill(60) });
    rights.canPlay = false;
    render(<App lockedBy="other" />);
    await settle();
    expect(posted.filter((p) => p.kind === 'pattern' && p.pattern)).toEqual([]);
    expect(level(renderOut(0.3, { steps: 2 }))).toBe(0);
  });

  it('KI-Delegation des eigenen Nutzers: das Muster läuft weiter', async () => {
    m.grants = { syntisampler: { delegatedBy: 'me' } };
    set('synth', { patch: SINE, notes: Array(16).fill(60) });
    render(<App mode="AUTO_AI" lockedBy="" open={false} />);
    await settle();
    expect(level(renderOut(0.3, { steps: 2 }))).toBeGreaterThan(0.05);
  });

  it('■ hält das Muster an, ▶ setzt es fort', async () => {
    set('synth', { patch: SINE, notes: Array(16).fill(60) });
    render(<App open={false} />);
    await settle();
    set('transport', { playing: false });
    await settle();
    renderOut(0.1);
    expect(level(renderOut(0.3, { steps: 2 }))).toBe(0);
    set('transport', { playing: true });
    await settle();
    expect(level(renderOut(0.3, { steps: 2 }))).toBeGreaterThan(0.05);
  });

  it('Befehl pattern_four wirkt auch bei geschlossenem Fenster auf das gewählte MPC-Pad', async () => {
    render(<App open={false} />);
    await settle();
    act(() => { window.dispatchEvent(new CustomEvent('monk:mcp-pattern', { detail: { preset: 'four' } })); });
    expect((readPluginSettings<{ patterns: Record<string, boolean[]> }>('syntisampler', { section: 'mpc' }))?.patterns['A:0']).toEqual(stepsOn(0, 4, 8, 12));
  });

  it('eine Übernahme aus der Bibliothek öffnet den passenden Bereich und lädt das Pad', async () => {
    sounds.set('blob:titel', tone(300, 0.1));
    m.samples.takeoverRequest = { pluginId: 'mcp', sample: { id: 's1', name: 'Snare', url: 'blob:titel' } };
    render(<App />);
    await settle();
    expect(screen.getByRole('button', { name: 'Pad 1: Snare' })).toBeTruthy();
    expect(engine.synti.sampleStatus('blob:titel')).toBe('ready');
  });

  it('eine Aufnahme bekommt nach dem Hochladen ihre Server-Adresse, ohne neu zu laden', async () => {
    sounds.set('blob:cap', tone(300, 0.1));
    set('sampler', { pads: { A: [{ url: 'blob:cap', name: 'CAP', sampleId: 'c1' }], B: [] } });
    const view = render(<App />);
    await settle();
    const loads = ofKind('sample').length;
    m.samples = { ...m.samples, samples: [{ id: 'c1', url: '/api/samples/c1' }] };
    view.rerender(<App />);
    await settle();
    expect(readSyntiSection('sampler').pads.A[0].url).toBe('/api/samples/c1');
    expect(ofKind('sample')).toHaveLength(loads);
    void engine.synti.pad(0);
    await settle();
    expect(level(renderOut(0.08))).toBeGreaterThan(0.1);
    m.samples = { ...m.samples, samples: [] };
  });
});
