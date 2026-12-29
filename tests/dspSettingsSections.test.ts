/**
 * dspMONK: `DspRack` schreibt nur seinen Abschnitt `rack`; alte flache Sessions werden ohne
 * Datenverlust übernommen, fremde Teile (`backendMain`, alter `terminal`-Stand) bleiben liegen.
 */
import { describe, expect, it } from 'vitest';
import { PluginSettingsStore } from '../src/core/session/pluginSettingsSync';
import { DSP_RACK_SECTION, dspRackSettings } from '../src/core/session/dspSettingsSections';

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
  it('alter flacher Stand wird übernommen, der Abschnitt hat Vorrang', () => {
    const old = { ...legacyTerminal, ...legacyRack, backendMain: { cutoff: 1000 } };
    expect(dspRackSettings(old)).toEqual(legacyRack);
    expect(dspRackSettings({ backendMain: {} })).toBeNull();
    expect(dspRackSettings(null)).toBeNull();
    expect(dspRackSettings({ ...legacyRack, rack: { filterOn: false } })).toEqual({ filterOn: false });
  });

  it('Rack-Schreiben lässt alles andere stehen', () => {
    const { store, sent } = makeStore();
    store.write('dsp', { ...legacyTerminal, ...legacyRack, terminal: { power: true }, backendMain: { cutoff: 1000 } });
    store.write('dsp', { ...dspRackSettings(store.read('dsp')), limCeiling: -3 }, DSP_RACK_SECTION);
    const now = store.read<Record<string, unknown>>('dsp')!;
    expect(dspRackSettings(now)).toEqual({ ...legacyRack, limCeiling: -3 });
    expect(now).toMatchObject({ backendMain: { cutoff: 1000 }, terminal: { power: true } });
    expect(sent.length).toBeGreaterThan(0);
  });
});
