/**
 * H1–H4 Rest: DSPTerminal und DspRack schreiben getrennte Abschnitte von `dsp`
 * (`terminal` / `rack`) und überschreiben sich nicht mehr; alte Sessions werden
 * ohne Datenverlust übernommen. Prüft Migration und das Zusammenspiel über den
 * echten Session-Store (Abschnitts-Schreiben).
 */
import { describe, expect, it } from 'vitest';
import { PluginSettingsStore } from '../src/core/session/pluginSettingsSync';
import { DSP_RACK_SECTION, DSP_TERMINAL_SECTION, dspRackSettings, dspTerminalSettings } from '../src/core/session/dspSettingsSections';

const legacyTerminal = { power: false, autoParams: { cutoff: 900 }, dynamics: { enabled: true }, engine: { oversampling: 4 } };
const legacyRack = { filterOn: true, cutoff: 3000, limOn: true, limCeiling: -6 };

function makeStore() {
  const sent: Record<string, unknown>[] = [];
  const store = new PluginSettingsStore({
    send: (_id, settings) => { sent.push(settings); },
    isHolder: () => true,
    setTimer: (fn) => { fn(); return 0; },
    clearTimer: () => undefined,
  });
  return { store, sent };
}

describe('dspMONK-Abschnitte', () => {
  it('Migration: alter Mischstand liefert beide Teile vollständig', () => {
    // Ein alter Stand kann beide Formen nebeneinander enthalten (letzter Schreiber gewinnt
    // nur bei gleichen Schlüsseln: `cutoff` gehört dem Rack-Stand, autoParams.cutoff dem Terminal).
    const old = { ...legacyTerminal, ...legacyRack, backendMain: { cutoff: 1000 } };
    expect(dspTerminalSettings(old)).toEqual(legacyTerminal);
    expect(dspRackSettings(old)).toEqual(legacyRack);
    expect(dspTerminalSettings(null)).toBeNull();
    expect(dspRackSettings({ backendMain: {} })).toBeNull();
  });

  it('neuer Abschnitt hat Vorrang vor alten Schlüsseln', () => {
    const raw = { ...legacyRack, rack: { filterOn: false }, terminal: { power: true } };
    expect(dspRackSettings(raw)).toEqual({ filterOn: false });
    expect(dspTerminalSettings(raw)).toEqual({ power: true });
  });

  it('Terminal- und Rack-Schreiben überschreiben sich nicht (Store, Abschnitte), backendMain bleibt', () => {
    const { store, sent } = makeStore();
    // Bestehende Session im alten Mischformat.
    store.write('dsp', { ...legacyTerminal, ...legacyRack, backendMain: { cutoff: 1000 } });
    store.write('dsp', { ...dspTerminalSettings(store.read('dsp')), power: true }, DSP_TERMINAL_SECTION);
    store.write('dsp', { ...dspRackSettings(store.read('dsp')), limCeiling: -3 }, DSP_RACK_SECTION);
    const now = store.read<Record<string, unknown>>('dsp')!;
    expect(dspTerminalSettings(now)).toEqual({ ...legacyTerminal, power: true });
    expect(dspRackSettings(now)).toEqual({ ...legacyRack, limCeiling: -3 });
    expect(now.backendMain).toEqual({ cutoff: 1000 });
    // Zweites Terminal-Schreiben lässt den Rack-Abschnitt stehen.
    store.write('dsp', { ...dspTerminalSettings(now), engine: { oversampling: 2 } }, DSP_TERMINAL_SECTION);
    expect(dspRackSettings(store.read('dsp'))).toEqual({ ...legacyRack, limCeiling: -3 });
    expect(sent.length).toBeGreaterThan(0);
  });
});
