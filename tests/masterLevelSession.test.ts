/**
 * TODO 3.5: Master-Lautstärke aus einer Quelle. Pult-Master-Fader (`mixer.desk.master`)
 * und masterMONK-Gain (`master.backendMain.gain`) werden nur in den Session-Stand
 * geschrieben – Adapter, MIDI und Sprachbefehl rufen keine lokale Engine-Stufe mehr.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  masterGainFromDb, masterGainToDb, requestDeskMasterLevel, requestDeskMasterLevelDb,
  requestMasterGainDb, setMasterLevelWriter,
} from '../src/core/session/masterLevelSession';
import { MixerPluginAdapter } from '../src/plugins/adapters/MixerPluginAdapter';
import { MasterPluginAdapter } from '../src/plugins/adapters/MasterPluginAdapter';
import { backendMainMasterGain } from '../src/core/dsp/backendMainMasterGain';

const deskMaster = vi.fn();
const masterGain = vi.fn();
setMasterLevelWriter({ deskMaster: (v) => deskMaster(v), masterGain: (v) => masterGain(v) });
afterEach(() => { deskMaster.mockClear(); masterGain.mockClear(); });

describe('Master-Lautstärke → Session-Stand', () => {
  it('Pult-Master: klemmt 0..1,5, verwirft NaN', () => {
    expect(requestDeskMasterLevel(0.7)).toBe(true);
    expect(deskMaster).toHaveBeenLastCalledWith(0.7);
    requestDeskMasterLevel(9);
    expect(deskMaster).toHaveBeenLastCalledWith(1.5);
    expect(requestDeskMasterLevel(Number.NaN)).toBe(false);
    expect(requestDeskMasterLevelDb(-6)).toBe(true);
    expect(deskMaster).toHaveBeenLastCalledWith(expect.closeTo(Math.pow(10, -6 / 20), 12));
    expect(masterGain).not.toHaveBeenCalled();
  });

  it('masterMONK-Gain: dB → linear wie `backendMainMasterGain` (max. 2)', () => {
    expect(requestMasterGainDb(-6)).toBe(true);
    const g = masterGain.mock.calls[0][0] as number;
    expect(g).toBe(backendMainMasterGain(true, { masterVolumeDb: -6 }));
    expect(backendMainMasterGain(true, { gain: g })).toBe(g);
    expect(masterGainFromDb(12)).toBe(2);
    expect(masterGainFromDb(-Infinity)).toBe(0);
    expect(masterGainToDb(1)).toBe(0);
    expect(requestMasterGainDb(Number.NaN)).toBe(false);
    expect(deskMaster).not.toHaveBeenCalled();
  });

  it('Adapter schreiben in den Session-Stand statt die lokale Engine zu stellen', async () => {
    const audio = { setMasterVolume: vi.fn(), setMasterVolumeDb: vi.fn(), setChannelGain: vi.fn(), setChannelPan: vi.fn(), updateMasterMe: vi.fn() };
    const context = { audio, isLockedByOther: () => false } as never;
    const mixer = new MixerPluginAdapter();
    await mixer.initialize(context);
    mixer.setParameter({ name: 'masterGain', value: 1.2 } as never);
    expect(deskMaster).toHaveBeenLastCalledWith(1.2);
    const master = new MasterPluginAdapter();
    await master.initialize(context);
    master.setParameter({ name: 'masterVolumeDb', value: -3 } as never);
    expect(masterGain).toHaveBeenLastCalledWith(Math.pow(10, -3 / 20));
    expect(audio.setMasterVolume).not.toHaveBeenCalled();
    expect(audio.setMasterVolumeDb).not.toHaveBeenCalled();
  });
});
