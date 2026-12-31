// @vitest-environment jsdom
// effectMONK und dspMONK: die sichtbaren Regler schreiben den Abschnitt `backendMain`,
// aus dem Backend-Main und Monitor rechnen (vorher nur lokaler Stand ohne Wirkung).
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ saved: {} as Record<string, Record<string, unknown>>, store: new Map<string, string>() }));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/utils/pluginSettings', () => ({
  readPluginSettings: (id: string, opts: { section?: string } = {}) => (opts.section ? m.saved[id]?.[opts.section] : m.saved[id]) ?? null,
  writePluginSettings: (id: string, value: object, opts: { section?: string } = {}) => {
    m.saved[id] = opts.section ? { ...m.saved[id], [opts.section]: value } : value as Record<string, unknown>;
  },
  flushPluginSettings: () => {},
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: { setDspParam: vi.fn(), setMasteringParams: vi.fn(), createVisualAnalyser: () => null, disconnectVisualAnalyser: vi.fn() } }));

vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ state: 'PRO', lockStatus: { active: true, lockedBy: 'me' }, updateState: () => {} }) }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me', onWaveformPeak: () => () => {}, onSessionEndpoints: () => () => {}, onSessionState: () => () => {} } }));
vi.mock('../src/utils/storage', async (orig) => ({ ...(await orig<object>()), storageSet: (k: string, v: string) => m.store.set(k, v), storageRemove: (k: string) => m.store.delete(k) }));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { EffectRack } from '../src/components/am/EffectRack';
import { DspRack } from '../src/components/am/DspRack';

afterEach(() => { cleanup(); m.saved = {}; m.store.clear(); });
const main = (id: string) => m.saved[id]?.backendMain as Record<string, unknown> | undefined;

describe('effectMONK-Rack', () => {
  it('Öffnen ändert nichts, ein Charakter setzt die Send-Parameter im Main', () => {
    m.saved.effect = { backendMain: { wet: 0, bits: 12 } };
    render(<EffectRack />);
    expect(main('effect')).toEqual({ wet: 0, bits: 12 });
    fireEvent.click(screen.getByRole('button', { name: 'Effekt-Charakter Wash' }));
    expect(main('effect')).toEqual({ wet: 0.55, feedback: 0.8, rate: 0.08, depth: 0.45, bits: 12 });
    expect(screen.getByRole('button', { name: 'Effekt-Charakter Wash' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('FX-Lock sperrt, ein fremder Session-Stand wird angezeigt', () => {
    render(<EffectRack fxLock />);
    fireEvent.click(screen.getByRole('button', { name: 'Effekt-Charakter Slap' }));
    expect(main('effect')).toBeUndefined();
    act(() => emitPluginSettings('effect', { backendMain: { wet: 0.42, feedback: 0.22, rate: 0.22, depth: 0.78 } }));
    expect(screen.getByRole('button', { name: 'Effekt-Charakter Chorus' }).getAttribute('aria-pressed')).toBe('true');
  });
});

const renderSources = () => { render(<DspRack />); fireEvent.click(screen.getByRole('button', { name: 'Quellen' })); };
const section = (name: string) => m.saved.dsp?.[name] as Record<string, any>;

describe('dspMONK-Rack', () => {
  it('Mastering-Kette: Filter und Stufen landen in `suite`', () => {
    render(<DspRack />);
    fireEvent.click(screen.getByRole('button', { name: '+ Filter' }));
    fireEvent.change(screen.getByLabelText('Filter 1: Typ'), { target: { value: 'linkwitz' } });
    expect(section('suite').filters).toEqual([expect.objectContaining({ type: 'linkwitz', targetFreq: 35 })]);
    fireEvent.click(screen.getByRole('button', { name: 'Limiter ein/aus' }));
    fireEvent.click(screen.getByRole('button', { name: 'Multiband ein/aus' }));
    expect(section('suite')).toMatchObject({ limiter: { on: true }, mb: { on: true } });
    expect(main('dsp')).toBeUndefined();
  });

  it('Lautsprecher-Ausgang: Aufbau, Weiche, Laufzeit und FIR-Datei landen in `output`', async () => {
    render(<DspRack />);
    fireEvent.click(screen.getByRole('button', { name: 'Lautsprecher-Ausgang' }));
    fireEvent.change(screen.getByLabelText('Aufbau laden'), { target: { value: 'way3sub' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lautsprecher-Ausgang ein/aus' }));
    expect(section('output')).toMatchObject({ on: true }); expect(section('output').out).toHaveLength(8);
    fireEvent.click(screen.getByRole('button', { name: /Sub 1/ }));
    fireEvent.change(screen.getByLabelText('Weiche Low-Pass'), { target: { value: 'lr48' } });
    fireEvent.change(screen.getByLabelText('Laufzeit in ms'), { target: { value: '7.25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Polarität umkehren' }));
    expect(section('output').out[6]).toMatchObject({ lp: 'lr48', lpHz: 90, delay: 7.25, invert: true, l: 0.5, r: 0.5 });
    const file = new File(['1\n0.5'], 'raum.txt');
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('1\n0.5').buffer });
    await act(async () => { fireEvent.change(screen.getByLabelText('FIR-Datei laden'), { target: { files: [file] } }); });
    const [fir] = section('output').firs;
    expect(fir).toMatchObject({ name: 'raum.txt', taps: 2, channels: 1 }); expect(m.store.size).toBe(1);
    fireEvent.change(screen.getByLabelText('Raumkorrektur vor der Matrix'), { target: { value: fir.id } });
    expect(section('output').room).toBe(fir.id);
    fireEvent.click(screen.getByRole('button', { name: 'raum.txt löschen' }));
    expect(section('output')).toMatchObject({ room: null, firs: [] }); expect(m.store.size).toBe(0);
  });

  it('Filter und Saturator schalten die Quellen-Stufe des Main, die Quellenwahl bleibt', () => {
    m.saved.dsp = { rack: { filterOn: true, cutoff: 900 }, backendMain: { targets: ['drop'] } };
    renderSources();
    // Alter lokaler Stand „an“ ohne Main-Wert: die Stufe ist in Wahrheit aus.
    expect(main('dsp')).toEqual({ targets: ['drop'] });
    fireEvent.click(screen.getByRole('button', { name: 'Filter ein/aus' }));
    expect(main('dsp')).toMatchObject({ targets: ['drop'], cutoff: 900, resonance: 0.5, depth: 0.2, drive: 0, compOn: false, limOn: false });
    fireEvent.click(screen.getByRole('button', { name: 'Modul Saturator' }));
    fireEvent.click(screen.getByRole('button', { name: 'Saturator ein/aus' }));
    expect(main('dsp')).toMatchObject({ depth: 0.2, drive: 0.3 });
    fireEvent.click(screen.getByRole('button', { name: 'Saturator ein/aus' }));
    fireEvent.click(screen.getByRole('button', { name: 'Modul Filter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Filter ein/aus' }));
    expect(main('dsp')).toMatchObject({ depth: 0, drive: 0 });
  });

  it('Kompressor und Limiter schalten den Main; alter Rack-Stand „an“ ohne Main-Wert zeigt aus', () => {
    m.saved.dsp = { rack: { compOn: true, compThreshold: -30, limOn: true } };
    renderSources();
    fireEvent.click(screen.getByRole('button', { name: 'Modul Kompressor' }));
    expect(screen.getByRole('button', { name: 'Kompressor ein/aus' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Kompressor ein/aus' }));
    expect(main('dsp')).toMatchObject({ compOn: true, compThreshold: -30, compRatio: 3, compMakeup: 0, limOn: false });
    fireEvent.click(screen.getByRole('button', { name: 'Modul Limiter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Limiter ein/aus' }));
    expect(main('dsp')).toMatchObject({ compOn: true, limOn: true, limThreshold: -6, limRatio: 20, limCeiling: -1 });
  });
});
