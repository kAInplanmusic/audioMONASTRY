// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spatialDevicePlayback } from '../src/audio/spatial/spatialDevicePlayback';
import type { OpenMeasureRig } from '../src/components/spatial/SpatialCalibrationPanel';
import { PRE_S, TAIL_S } from '../src/core/spatial/v2/roomMeasurement';
import { VSO_BLOCK, type VirtualSpatialOutputConsumer } from '../src/core/spatial/v2/virtualSpatialOutput';
import { SpatialDevicePanel } from '../src/components/spatial/SpatialDevicePanel';
import {
  assignPortsInOrder, confirmDevicePort, deviceProfileStatus, listSpatialOutputDevices, logicalChannelIds, normalizeOutputDevices,
  removeOutputProfile, selectOutputDevice, setDevicePort, setDeviceRate,
} from '../src/core/spatial/v2/deviceProfile';
import { virtualSpatialOutputLayout } from '../src/core/spatial/v2/virtualSpatialOutput';
import { normalizeRoomSetup, planRoomLayout, withRoomRevision, type SpatialRoomSetup } from '../src/core/spatial/v2/roomSetup';
import { importSpatialRoomPresetText, parseSpatialRoomPreset, serializeSpatialRoomPreset } from '../src/core/spatial/v2/roomFormat';
import { MOCK_DEVICES, MockDevice } from './helpers/spatialDeviceMocks';

const USB = { key: 'out-usb-interface', label: 'USB Interface' };
const profileOf = (sats: number, subs = 0) => assignPortsInOrder(selectOutputDevice(undefined, USB), logicalChannelIds(sats, subs));

describe('Geräteprofil', () => {
  it('logische Kanäle heißen fest wie am virtuellen Ausgang', () => {
    for (const [sats, subs] of [[12, 0], [32, 2]])
      expect(logicalChannelIds(sats, subs)).toEqual(virtualSpatialOutputLayout(sats, subs).map((c) => c.label));
    expect(() => logicalChannelIds(18, 0)).toThrow();
  });

  it('merkt Anschlüsse und Rate je Gerät; Wechsel bringt das alte Profil zurück', () => {
    let s = setDeviceRate(setDevicePort(profileOf(12), 'SAT01', 20), 96000);
    s = selectOutputDevice(s, { key: 'out-anderes', label: 'Anderes' });
    expect(s.profiles['out-anderes']).toEqual({ label: 'Anderes', sampleRate: 48000, ports: {} });
    s = selectOutputDevice(s, null);
    expect(s.activeKey).toBeNull();
    s = selectOutputDevice(s, USB);
    expect(s.profiles[USB.key]).toMatchObject({ sampleRate: 96000, ports: { SAT01: { port: 20, confirmed: false } } });
    expect(removeOutputProfile(s, USB.key)).toMatchObject({ activeKey: null, profiles: { 'out-anderes': {} } });
  });

  it('fertig erst, wenn alles zugeordnet, eindeutig, vorhanden und bestätigt ist', () => {
    const channels = logicalChannelIds(12, 0);
    let s = profileOf(12);
    const status = (ports?: number) => deviceProfileStatus(s.profiles[USB.key], channels, ports);
    expect(status(12)).toMatchObject({ missing: [], conflicts: [], outOfRange: [], ready: false });
    for (const c of channels) s = confirmDevicePort(s, c, true);
    expect(status(12).ready).toBe(true);
    expect(status().ready).toBe(false);
    expect(status(8).outOfRange).toEqual(['SAT09', 'SAT10', 'SAT11', 'SAT12']);
    expect(confirmDevicePort(setDevicePort(s, 'SAT01', 0), 'SAT99', true)).toEqual(s);
    s = setDevicePort(s, 'SAT01', 1);
    expect(status(12)).toMatchObject({ conflicts: ['SAT01', 'SAT02'], unconfirmed: ['SAT01'], ready: false });
    s = setDevicePort(s, 'SAT01', null);
    expect(status(12).missing).toEqual(['SAT01']);
  });

  it('sperrt namenlose und doppelte Geräte, blendet Pseudogeräte aus', () => {
    const d = (deviceId: string, label: string, kind = 'audiooutput') => ({ deviceId, label, kind });
    const list = listSpatialOutputDevices([d('default', 'Standard'), d('m', 'Mikro', 'audioinput'), d('a', 'USB Interface'), d('b', 'Dongle'), d('c', 'Dongle'), d('e', '')]);
    expect(list.map((x) => [x.deviceId, x.key, !!x.blocked])).toEqual([['a', USB.key, false], ['b', 'out-dongle', true], ['c', 'out-dongle', true], ['e', '', true]]);
  });

  it('prüft fremde Daten und erträgt Unsinn', () => {
    expect(normalizeOutputDevices(null)).toBeNull();
    expect(normalizeOutputDevices(JSON.parse(`{"activeKey":"out-x","profiles":{"__proto__":{"label":"a","ports":{}},"böse":{"label":"b","ports":{}},
      "out-x":{"label":"X","sampleRate":7,"ports":{"SAT01":{"port":3,"confirmed":"ja"},"SAT33":{"port":1},"SAT02":{"port":-1}}}}}`)))
      .toEqual({ activeKey: 'out-x', profiles: { 'out-x': { label: 'X', sampleRate: 48000, ports: { SAT01: { port: 3, confirmed: false } } } } });
    expect(normalizeOutputDevices({ activeKey: 'out-weg', profiles: {} })).toEqual({ activeKey: null, profiles: {} });
  });
});

describe('Profil im Raumstand', () => {
  const room = normalizeRoomSetup({ version: 2, widthM: 8, depthM: 8, satellites: 12, sources: { channel1: { x: 1, y: 1 } } });
  const withOutput: SpatialRoomSetup = { ...room, output: profileOf(12) };

  it('überlebt Speichern und Datei, zählt als Änderung und lässt den Raumplan gleich', () => {
    expect('output' in room).toBe(false);
    expect(normalizeRoomSetup(JSON.parse(JSON.stringify(withOutput)))).toEqual(withOutput);
    expect(withRoomRevision(room, withOutput).revision).toBe(room.revision + 1);
    expect(planRoomLayout(withOutput)).toEqual(planRoomLayout(room));
    const file = parseSpatialRoomPreset(serializeSpatialRoomPreset(withOutput));
    expect(file).toMatchObject({ ok: true, ignored: [], room: { output: withOutput.output } });
  });

  it('eine Datei ohne Geräteprofile löscht die Anschlüsse vor Ort nicht', () => {
    let written: SpatialRoomSetup | null = null;
    importSpatialRoomPresetText(serializeSpatialRoomPreset(room), { isHolder: () => true, current: () => withOutput,
      write: (r) => { written = r; }, flush: () => undefined, confirmConversion: () => true });
    expect(written!.output).toEqual(withOutput.output);
  });
});

describe('Bedienung', () => {
  let fire: () => void = () => undefined;
  let list: { kind: string; deviceId: string; label: string }[] = [];
  let mock: MockDevice;
  let latest: SpatialRoomSetup;
  beforeEach(() => {
    list = [{ kind: 'audiooutput', deviceId: 'dev-1', label: USB.label }];
    mock = new MockDevice(MOCK_DEVICES.discrete34);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      enumerateDevices: async () => list,
      addEventListener: (_: string, cb: () => void) => { fire = cb; }, removeEventListener: () => undefined } });
  });
  afterEach(() => { cleanup(); spatialDevicePlayback.detach(); Reflect.deleteProperty(navigator, 'mediaDevices'); });

  function Host({ disabled = false, openRig }: { disabled?: boolean; openRig?: OpenMeasureRig }) {
    const [room, setRoom] = useState(() => normalizeRoomSetup({ version: 2, widthM: 8, depthM: 8, satellites: 12, subs: 1 }));
    latest = room;
    return <SpatialDevicePanel room={room} disabled={disabled} createAdapter={() => mock} openRig={openRig}
      onChange={(change) => setRoom((old) => ({ ...old, output: change(old.output) }))}/>;
  }
  const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
  const pick = async () => {
    await screen.findByRole('option', { name: USB.label });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ausgabegerät wählen' }), { target: { value: USB.key } });
  };

  it('Gerät wählen → prüfen → zuordnen → freigeben → testen → bestätigen', async () => {
    render(<Host />);
    await pick();
    expect(mock.opened).toBe(0);
    fireEvent.click(button('DER REIHE NACH'));
    expect(button('Testton auf SAT01').disabled).toBe(true);
    fireEvent.click(button('GERÄT PRÜFEN'));
    await screen.findByText(/34 Kanäle am Gerät\. Noch nicht bestätigt: 13 von 13/);
    expect(button('Testton auf SAT01').disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Verstärker sind leise/ }));
    fireEvent.click(button('Testton auf SUB01'));
    await waitFor(() => expect(mock.opened).toBe(1));
    fireEvent.click(await screen.findByRole('button', { name: 'TON STOPP' }));
    await waitFor(() => expect(mock.closed).toBe(1));
    fireEvent.click(screen.getByRole('checkbox', { name: /^SUB01 am richtigen/ }));
    expect(latest.output!.profiles[USB.key].ports.SUB01).toEqual({ port: 12, confirmed: true });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Anschluss für SUB01' }), { target: { value: '1' } });
    expect(latest.output!.profiles[USB.key].ports.SUB01).toEqual({ port: 0, confirmed: false });
    expect(screen.getByRole('status', { name: 'Gerätestatus' }).textContent).toContain('Doppelt belegt: SAT01, SUB01');
    expect(button('Testton auf SAT02').disabled).toBe(true);
  });

  it('abgezogenes Gerät beendet den Ton und verlangt neue Prüfung; das Profil bleibt', async () => {
    render(<Host />);
    await pick();
    fireEvent.click(button('DER REIHE NACH'));
    fireEvent.click(button('GERÄT PRÜFEN'));
    await screen.findByText(/34 Kanäle/);
    fireEvent.click(screen.getByRole('checkbox', { name: /Verstärker sind leise/ }));
    fireEvent.click(button('Testton auf SAT01'));
    await waitFor(() => expect(mock.opened).toBe(1));
    list = [];
    await act(async () => { fire(); });
    await waitFor(() => expect(mock.closed).toBe(1));
    expect(screen.getByText(/Gerät nicht angeschlossen/)).toBeTruthy();
    expect(Object.keys(latest.output!.profiles[USB.key].ports)).toHaveLength(13);
    list = [{ kind: 'audiooutput', deviceId: 'dev-2', label: USB.label }];
    await act(async () => { fire(); });
    await screen.findByText(/Gerät noch nicht geprüft/);
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /Verstärker sind leise/ }).checked).toBe(false);
  });

  it('zu wenige Kanäle und ein defektes Gerät werden benannt, ohne Test', async () => {
    mock = new MockDevice({ ...MOCK_DEVICES.discrete34, maxDiscreteChannels: 2 });
    render(<Host />);
    await pick();
    fireEvent.click(button('DER REIHE NACH'));
    fireEvent.click(button('GERÄT PRÜFEN'));
    expect((await screen.findByRole('alert')).textContent).toBe('Das Gerät hat 2 Kanäle, gebraucht werden 13.');
    fireEvent.click(screen.getByRole('checkbox', { name: /Verstärker sind leise/ }));
    expect(button('Testton auf SAT01').disabled).toBe(true);
    mock.probe = async () => { throw new Error('belegt'); };
    fireEvent.click(button('GERÄT PRÜFEN'));
    await screen.findByText('Gerät nicht nutzbar: belegt');
  });

  const confirmAll = async () => {
    await pick();
    fireEvent.click(button('DER REIHE NACH'));
    fireEvent.click(button('GERÄT PRÜFEN'));
    await screen.findByText(/34 Kanäle/);
    for (const box of screen.getAllByRole('checkbox', { name: /am richtigen Lautsprecher gehört/ })) fireEvent.click(box);
  };

  it('Musik erst nach Bestätigung aller Kanäle und Sicherheitsabfrage; Stopp gibt das Gerät frei', async () => {
    render(<Host />);
    await confirmAll();
    let consumer: VirtualSpatialOutputConsumer | null = null;
    expect(button('MUSIK AUF DIESES GERÄT').disabled).toBe(true);
    act(() => spatialDevicePlayback.attach({ subscribeVirtualOutput: (c) => { consumer = c; return () => { consumer = null; }; } }, 48000));
    expect(button('MUSIK AUF DIESES GERÄT').disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Verstärker sind leise/ }));
    fireEvent.click(button('MUSIK AUF DIESES GERÄT'));
    await screen.findByRole('button', { name: 'MUSIK STOPP' });
    expect(button('Testton auf SAT01').disabled).toBe(true);
    act(() => { for (let i = 0; i < 400; i++) consumer!({ sequence: i, endFrame: 0, channels: Array.from({ length: 13 }, (_, c) => new Float32Array(VSO_BLOCK).fill(c / 100)) }); });
    expect(mock.ports[12][500]).toBeCloseTo(0.12, 4);
    fireEvent.click(button('MUSIK STOPP'));
    expect(consumer).toBeNull();
    await waitFor(() => expect(mock.closed).toBe(1));
  });

  it('Einmessen: Checkliste → Messung → Vorschlag übernehmen → A/B → verwerfen', async () => {
    let closed = 0;
    const openRig: OpenMeasureRig = async (_device, config) => ({ sampleRate: config.sampleRate,
      measure: async (channel, stimulus) => {
        const pre = PRE_S * 48000, recording = new Float32Array(pre + stimulus.length + TAIL_S * 48000);
        const s = SPEAKER_DELAY[channel] ?? 0;
        for (let i = 0; i < recording.length; i++) recording[i] = ((i * 7919) % 101 - 50) * 1e-7;
        for (let i = 0; i < stimulus.length; i++) recording[pre + 2000 + s + i] += stimulus[i] * (channel === 1 ? 0.4 : 0.5);
        return { recording, stimulusAt: pre };
      }, close: async () => { closed++; } });
    render(<Host openRig={openRig}/>);
    await confirmAll();
    // Laufzeiten wie im Raumplan, damit die Plausibilitätsprüfung passt.
    const sats = planRoomLayout(latest).speakers.filter((s) => s.role === 'satellite').map((s) => Math.hypot(s.positionM.x, s.positionM.y));
    const SPEAKER_DELAY = sats.map((d) => Math.round((d - Math.min(...sats)) / 343 * 48000));
    fireEvent.click(screen.getByRole('checkbox', { name: /^Verstärker sind leise gestellt, niemand/ }));
    fireEvent.click(button(/^EINMESSEN/));
    expect(button('MESSUNG STARTEN').disabled).toBe(true);
    for (const box of within(screen.getByRole('group', { name: 'Sicherheit' })).getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(button('MESSUNG STARTEN'));
    await screen.findByRole('table', { name: 'Messergebnis' }, { timeout: 25000 });
    expect(closed).toBe(1);
    expect(latest.output!.profiles[USB.key].calibration).toBeUndefined();
    fireEvent.click(button('VORSCHLAG ÜBERNEHMEN'));
    const cal = () => latest.output!.profiles[USB.key].calibration;
    expect(cal()!.enabled).toBe(true); expect(cal()!.channels.SAT02.trimDb).toBe(0); expect(cal()!.channels.SAT01.trimDb).toBeCloseTo(-1.9, 1);
    fireEvent.click(button('KORREKTUR AN (B)')); expect(cal()!.enabled).toBe(false);
    fireEvent.click(button('KORREKTUR VERWERFEN')); expect(cal()).toBeUndefined();
  }, 40000);

  it('Einmessen: Abbruch und fehlendes Mikrofon werden gemeldet, nichts wird gespeichert', async () => {
    let mode: 'hang' | 'fail' = 'fail';
    const openRig: OpenMeasureRig = async () => {
      if (mode === 'fail') throw new Error('kein Mikrofon');
      return { sampleRate: 48000, close: async () => undefined, measure: (_c, _s, signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('x'))); }) };
    };
    render(<Host openRig={openRig}/>);
    await confirmAll();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Verstärker sind leise gestellt, niemand/ }));
    fireEvent.click(button(/^EINMESSEN/));
    for (const box of within(screen.getByRole('group', { name: 'Sicherheit' })).getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(button('MESSUNG STARTEN'));
    await screen.findByText('Messung gestoppt: kein Mikrofon');
    mode = 'hang';
    fireEvent.click(button('MESSUNG STARTEN'));
    fireEvent.click(await screen.findByRole('button', { name: 'ABBRECHEN' }));
    await screen.findByText('Messung abgebrochen.');
    expect(latest.output!.profiles[USB.key].calibration).toBeUndefined();
  });

  it('wer das Plugin nicht hält, kann nichts wählen', async () => {
    render(<Host disabled />);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Ausgabegerät wählen' });
    expect(select.disabled).toBe(true);
    expect(within(select).getAllByRole('option')[0].textContent).toBe('Virtuell (kein Hardwareausgang)');
    await screen.findByRole('option', { name: USB.label });
  });
});
