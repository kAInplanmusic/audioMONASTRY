// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpatialMeterHistoryPanel } from '../src/components/spatial/SpatialMeterHistoryPanel';
import { spatialMeterBridge } from '../src/core/spatial/v2/meterBridge';
import { METER_HISTORY_S, meterHistoryToCsv, SpatialMeterHistory } from '../src/core/spatial/v2/meterHistory';
import type { VirtualFrame } from '../src/core/spatial/v2/virtualInterface';
import { DEFAULT_ROOM_SETUP } from '../src/core/spatial/v2/roomSetup';

const frame = (sequence: number, peak: number, extra: Partial<VirtualFrame> = {}, ch: object = {}): VirtualFrame => ({
  sequence, sampleRate: 48000, frameLength: 24000,
  channels: Array.from({ length: 12 }, (_, channel) => ({ channel, peak, rms: peak / 2, active: true, clipped: false, ...ch })), ...extra });
afterEach(() => { cleanup(); vi.useRealTimers(); spatialMeterBridge.clear(); });

describe('spatialMONK: Messverlauf', () => {
  it('fasst je Sekunde zusammen, behält 60 s und zählt nichts doppelt', () => {
    const h = new SpatialMeterHistory();
    h.add(null);
    h.add(frame(1, 0.1)); h.add(frame(1, 1)); h.add(frame(2, 0.5));
    expect(h.snapshot()).toMatchObject({ seconds: 1 });
    expect(h.snapshot().channels[0]).toMatchObject({ maxPeakDb: -6, clippedSeconds: 0 });
    expect(h.snapshot().channels[0].rmsDb).toBeCloseTo(20 * Math.log10(Math.sqrt((0.05 ** 2 + 0.25 ** 2) / 2)), 0);
    for (let i = 3; i < 3 + 2 * METER_HISTORY_S; i++) h.add(frame(i, 0.01));
    const s = h.snapshot();
    expect(s.seconds).toBe(METER_HISTORY_S);
    expect(s.channels[0].peaksDb).toHaveLength(METER_HISTORY_S);
    expect(s.channels[0].maxPeakDb).toBe(-40);
  });
  it('andere Kanalzahl beginnt neu; Übersteuerung, Trennung und Aussetzer stehen in der CSV', () => {
    const h = new SpatialMeterHistory();
    h.add({ ...frame(1, 0.5), channels: frame(1, 0.5).channels.concat(frame(1, 0.5).channels.slice(0, 4)) });
    h.add(frame(2, 1, { underruns: 3, latencyMs: 41.6 }, { clipped: true, disconnected: true }));
    const s = h.snapshot();
    expect(s.channels).toHaveLength(12);
    const csv = meterHistoryToCsv(s, ['front-2'], DEFAULT_ROOM_SETUP).trim().split('\n');
    expect(csv[0]).toContain('Underruns 3'); expect(csv[0]).toContain('42 ms');
    expect(csv).toHaveLength(14);
    expect(csv[2].startsWith('front-2,0,-6,1,1,')).toBe(true);
    expect(csv[3].startsWith('Kanal 2,')).toBe(true);
    expect(new Set(csv.slice(1).map((l) => l.split(',').length)).size).toBe(1);
  });
  it('Anzeige liest die echte Messbrücke und räumt beim Schließen auf', () => {
    vi.useFakeTimers();
    const { unmount } = render(<SpatialMeterHistoryPanel room={{ ...DEFAULT_ROOM_SETUP, satellites: 12 }}/>);
    expect(screen.getByText('Noch keine Messwerte.')).toBeTruthy();
    act(() => {
      spatialMeterBridge.configure(12);
      spatialMeterBridge.ingestAggregatedPCM({ channels: 12, frameLength: 1920, peak: new Array(12).fill(0.5), rms: new Array(12).fill(0.1) });
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('row', { name: /^front-2 -6 dBFS/ })).toBeTruthy();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
