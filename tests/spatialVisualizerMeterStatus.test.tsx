// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeRoomSetup, planRoomLayout } from '../src/core/spatial/v2/roomSetup';
import { SpatialLiveVisualizer } from '../src/components/spatial/SpatialLiveVisualizer';
import type { VirtualFrame } from '../src/core/spatial/v2/virtualInterface';

afterEach(cleanup);

describe('Visualisierung zeigt echte Post-Router-Meter statt Animation', () => {
  it('LED nur für gemessenes Signal; Status, Clip, Verzug und Underruns sichtbar', () => {
    const room = normalizeRoomSetup({ widthM: 8, depthM: 8, satellites: 12 });
    const layout = planRoomLayout(room);
    const sats = layout.speakers.filter((s) => s.role === 'satellite');
    const ch = (i: number) => sats[i].outputChannel ?? i;
    const channels = sats.map((_, c) => ({ channel: c, peak: 0, rms: 0, active: false, clipped: false,
      muted: false, disconnected: false, unassigned: false }));
    channels[ch(0)] = { ...channels[ch(0)], peak: 0.5, rms: 0.3, active: true };
    channels[ch(1)] = { ...channels[ch(1)], peak: 1.2, rms: 0.9, active: true, clipped: true };
    channels[ch(2)] = { ...channels[ch(2)], muted: true };
    channels[ch(3)] = { ...channels[ch(3)], disconnected: true };
    channels[ch(4)] = { ...channels[ch(4)], unassigned: true };
    const frame: VirtualFrame = { sequence: 1, sampleRate: 48000, frameLength: 1920, channels,
      underruns: 2, latencyMs: 31.4, source: 'post-router' };
    render(<SpatialLiveVisualizer room={room} layout={layout} frame={frame} onClose={() => {}} />);
    expect(screen.getByText(/POST-ROUTER-PCM · Verzug 31 ms · Underruns 2/)).toBeTruthy();
    const el = (i: number) => screen.getByTestId(`vis-speaker-${sats[i].id}`);
    expect(el(0).getAttribute('data-led')).toBe('on');
    expect(el(1).getAttribute('data-clip')).toBe('true');
    expect(el(2).getAttribute('data-status')).toBe('muted');
    expect(el(3).getAttribute('data-status')).toBe('disconnected');
    expect(el(4).getAttribute('data-status')).toBe('unassigned');
    const leds = sats.filter((_, i) => el(i).getAttribute('data-led') === 'on').length;
    expect(leds).toBe(2);
  });
});
