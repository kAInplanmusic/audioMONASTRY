import { describe, expect, it } from 'vitest';
import { DEFAULT_ROOM_SETUP, planRoomLayout } from '../src/core/spatial/v2/roomSetup';
import { SOUND_SPEED_MPS } from '../src/core/spatial/v2/clubPlanner';
import { buildSpeakerReport, speakerReportToCsv, SPEAKER_REPORT_BASIS } from '../src/core/spatial/v2/speakerReport';

const sp = (id: string, x: number, y: number, ch: number | null = null, role: 'satellite' | 'subwoofer' = 'satellite') =>
  ({ id, role, kind: 'auto' as const, positionM: { x, y }, autoM: { x, y }, outputChannel: ch });

describe('spatialMONK speaker report', () => {
  it('computes azimuth, distance, delay and adjacent gaps', () => {
    const rep = buildSpeakerReport({ speakers: [sp('F', 0, 2, 0), sp('R', 2, 0, 1), sp('B', 0, -2), sp('L', -1, 1),
      sp('sub-1', 0, 3, 4, 'subwoofer')] });
    const by = Object.fromEntries(rep.rows.map((r) => [r.id, r]));
    expect(rep.basis).toBe(SPEAKER_REPORT_BASIS);
    expect(by.F.azimuthDeg).toBe(0);
    expect(by.R.azimuthDeg).toBe(90);
    expect(by.B.azimuthDeg).toBe(180);
    expect(by.L.azimuthDeg).toBe(315);
    expect(by.F.distanceM).toBe(2);
    expect(by.F.theoreticalDelayMs).toBeCloseTo(2 / SOUND_SPEED_MPS * 1000, 2);
    expect(by.B.largestAdjacentGapDeg).toBe(135);
    expect(by.F.largestAdjacentGapDeg).toBe(90);
    expect(by.L.largestAdjacentGapDeg).toBe(135);
    expect(by['sub-1'].largestAdjacentGapDeg).toBeNull();
    expect(rep.maxAngularGapDeg).toBe(135);
  });

  it('matches the auto-plan max gap for the default room', () => {
    const layout = planRoomLayout(DEFAULT_ROOM_SETUP);
    const rep = buildSpeakerReport(layout, DEFAULT_ROOM_SETUP.listenerM);
    expect(rep.rows).toHaveLength(layout.speakers.length);
    expect(rep.maxAngularGapDeg).toBeCloseTo(layout.plan!.maxAngularGapDeg, 2);
  });

  it('respects an off-centre listener', () => {
    const rep = buildSpeakerReport({ speakers: [sp('A', 0, 2), sp('B', 0, -2)] }, { x: 0, y: 1 });
    expect(rep.rows[0].distanceM).toBe(1);
    expect(rep.rows[1].distanceM).toBe(3);
  });

  it('exports CSV labelled as computed, 1-based channels', () => {
    const csv = speakerReportToCsv(buildSpeakerReport({ speakers: [sp('F', 0, 2, 0), sp('B,x', 0, -2)] }));
    const lines = csv.trim().split('\n');
    expect(lines[0]).toContain('not measured');
    expect(lines[1]).toContain('theoretical_delay_ms_computed');
    expect(lines[2].split(',')[6]).toBe('1');
    expect(lines[3].startsWith('"B,x"')).toBe(true);
  });
});
