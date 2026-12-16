import { speakerHeadDirection } from './binauralGeometry';
import { SOUND_SPEED_MPS } from './clubPlanner';
import type { SpatialVec2 } from './model';
import type { RoomLayout } from './roomSetup';

/**
 * spatialMONK · Bericht je Lautsprecher (TODO 5.1 „Panning-Qualität – Rest“).
 * Reine Funktion, kein Audio. Alle Werte sind aus der Geometrie GERECHNET
 * (geschätzt), nicht im Raum gemessen; Laufzeit = Abstand / Schallgeschwindigkeit
 * im Freifeld, ohne Geräte-/Wandler-/Netzlatenz.
 */
export const SPEAKER_REPORT_BASIS = 'computed-geometry-not-measured' as const;

export interface SpeakerReportRow {
  id: string;
  role: 'satellite' | 'subwoofer';
  xM: number;
  yM: number;
  /** 0..360°, 0° vorn, +90° rechts, vom Hörplatz aus. */
  azimuthDeg: number;
  distanceM: number;
  /** Null-basierter Hardwarekanal; null = nicht zugeordnet. */
  outputChannel: number | null;
  /** Größere der beiden Winkellücken zu den Nachbar-Satelliten; null für Subs. */
  largestAdjacentGapDeg: number | null;
  /** Theoretische Laufzeit Lautsprecher → Hörplatz (ms). */
  theoreticalDelayMs: number;
}

export interface SpeakerReport {
  basis: typeof SPEAKER_REPORT_BASIS;
  soundSpeedMps: number;
  listenerM: SpatialVec2;
  maxAngularGapDeg: number | null;
  rows: SpeakerReportRow[];
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function buildSpeakerReport(layout: Pick<RoomLayout, 'speakers'>,
  listenerM: SpatialVec2 = { x: 0, y: 0 }): SpeakerReport {
  const rows: SpeakerReportRow[] = layout.speakers.map((s) => {
    const dir = speakerHeadDirection(s.positionM, listenerM);
    return {
      id: s.id, role: s.role, xM: r3(s.positionM.x), yM: r3(s.positionM.y),
      azimuthDeg: r3((dir.azimuthDeg + 360) % 360), distanceM: r3(dir.distanceM),
      outputChannel: s.outputChannel, largestAdjacentGapDeg: null,
      theoreticalDelayMs: r3(dir.distanceM / SOUND_SPEED_MPS * 1000),
    };
  });
  const sats = rows.filter((r) => r.role === 'satellite')
    .sort((a, b) => a.azimuthDeg - b.azimuthDeg || a.id.localeCompare(b.id));
  let maxGap: number | null = null;
  if (sats.length >= 2) {
    const gaps = sats.map((s, i) => (sats[(i + 1) % sats.length].azimuthDeg - s.azimuthDeg + 360) % 360);
    sats.forEach((s, i) => {
      s.largestAdjacentGapDeg = r3(Math.max(gaps[i], gaps[(i - 1 + sats.length) % sats.length]));
    });
    maxGap = r3(Math.max(...gaps));
  }
  return { basis: SPEAKER_REPORT_BASIS, soundSpeedMps: SOUND_SPEED_MPS,
    listenerM: { ...listenerM }, maxAngularGapDeg: maxGap, rows };
}

const CSV_HEADER = 'id,role,x_m,y_m,azimuth_deg_computed,distance_m_computed,output_channel,' +
  'largest_gap_deg_computed,theoretical_delay_ms_computed';

/** CSV für den ausdrücklichen Nutzerexport; Kanal 1-basiert, leer = nicht zugeordnet. */
export function speakerReportToCsv(report: SpeakerReport): string {
  const esc = (v: string) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  const lines = [
    `# spatialMONK speaker report; basis=${report.basis}; sound_speed_mps=${report.soundSpeedMps}; ` +
      `listener=${report.listenerM.x},${report.listenerM.y}; estimated, not measured`,
    CSV_HEADER,
    ...report.rows.map((r) => [esc(r.id), r.role, r.xM, r.yM, r.azimuthDeg, r.distanceM,
      r.outputChannel === null ? '' : r.outputChannel + 1,
      r.largestAdjacentGapDeg ?? '', r.theoreticalDelayMs].join(',')),
  ];
  return lines.join('\n') + '\n';
}

export const speakerReportFileName = (d = new Date()) =>
  `spatialmonk-speaker-report-${d.toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
