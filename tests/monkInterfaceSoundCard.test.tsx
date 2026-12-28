// @vitest-environment jsdom
/** TODO 5.3: „MONK Interface“ steht als Soundkarte in den Listen und lässt sich dort wählen. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const { engine } = vi.hoisted(() => ({
  engine: { setOutputDevice: vi.fn(async () => {}), getAudioHealth: () => ({ sampleRate: 48000 }) },
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));
vi.mock('../src/utils/mediaDevices', () => ({
  enumerateMediaDevices: async () => [
    { kind: 'audiooutput', deviceId: 'os-monk', label: 'MONK Interface 16 (USB)' },
    { kind: 'audiooutput', deviceId: 'usb', label: 'Scarlett USB' },
  ],
  requestUserMedia: vi.fn(),
}));

import { MonkInterfaceOption, MonkInterfaceStatus } from '../src/components/MonkInterfaceOption';
import { MONK_INTERFACE_ID, monkInterface } from '../src/audio/spatial/monkInterface';
import { audioDeviceManager } from '../src/utils/audioDeviceManager';

class Card {
  static running = false;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() { queueMicrotask(() => (Card.running ? this.onmessage?.({ data: '{"type":"hello"}' }) : this.onclose?.())); }
  close(): void { /* nichts */ }
}
const List = () => (
  <><select aria-label="Karte" onChange={(e) => void audioDeviceManager.selectOutput(e.target.value)}>
    <option value="usb">Scarlett USB</option><MonkInterfaceOption /></select><MonkInterfaceStatus /></>
);
const entry = () => screen.queryByRole('option', { name: /MONK Interface/ });

describe('MONK Interface als Soundkarte', () => {
  beforeEach(() => { Card.running = false; vi.useFakeTimers(); vi.stubGlobal('WebSocket', Card); vi.stubGlobal('navigator', { userAgent: 'X11; Linux x86_64' }); });
  afterEach(() => { monkInterface.setEnabled(false); cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('Eintrag kommt mit dem Programm; Wahl lässt das hörbare Gerät unverändert, Abwahl schaltet ab', async () => {
    const stop = monkInterface.watch();
    render(<List />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(entry()).toBeNull();
    Card.running = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(entry()?.textContent).toBe('MONK Interface');
    await act(async () => { fireEvent.change(screen.getByLabelText('Karte'), { target: { value: MONK_INTERFACE_ID } }); });
    expect(monkInterface.isWanted()).toBe(true);
    expect(engine.setOutputDevice).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('bereit');
    Card.running = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(entry()?.textContent).toContain('nicht gestartet');
    await act(async () => { fireEvent.change(screen.getByLabelText('Karte'), { target: { value: 'usb' } }); });
    expect(monkInterface.getState().enabled).toBe(false);
    expect(engine.setOutputDevice).toHaveBeenCalledWith('usb');
    stop();
  });

  it('die gleichnamige Betriebssystem-Karte (nur Stereo) steht nicht doppelt in der Liste', async () => {
    expect((await audioDeviceManager.refresh()).map((d) => d.deviceId)).toEqual(['usb']);
  });
});
