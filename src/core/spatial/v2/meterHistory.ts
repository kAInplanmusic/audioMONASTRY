/**
 * spatialMONK · Messverlauf je Kanal (TODO 5.1 P1): letzte 60 Sekunden der echten
 * Post-Router-Messung, je Sekunde ein Wert. Haupt-Thread, nur gemessene Werte.
 */
import type { VirtualFrame } from './virtualInterface';

export const METER_HISTORY_S = 60;
const SILENT_DB = -120;

export interface ChannelHistory {
  /** Höchster Spitzenwert je Sekunde (dBFS), älteste zuerst; `null` = keine Messung. */
  peaksDb: (number | null)[];
  maxPeakDb: number | null;
  /** Leistungsmittel über den Zeitraum (dBFS). */
  rmsDb: number | null;
  /** Sekunden mit Übersteuerung bzw. ohne Signalweg. */
  clippedSeconds: number;
  disconnectedSeconds: number;
}
export interface MeterHistorySnapshot { seconds: number; sampleRate: number; underruns: number; maxLatencyMs: number | null; channels: ChannelHistory[] }

interface Second { peak: Float32Array; energy: Float64Array; clip: Uint8Array; off: Uint8Array; frames: number; underruns: number; latencyMs: number | null }
const db = (v: number) => Math.round(Math.max(SILENT_DB, 20 * Math.log10(Math.max(v, 1e-9))) * 10) / 10;

export class SpatialMeterHistory {
  private readonly seconds: Second[] = [];
  private sampleRate = 0;
  private channels = 0;
  private lastSequence = -1;

  clear(): void { this.seconds.length = 0; this.lastSequence = -1; }

  add(frame: VirtualFrame | null): void {
    if (!frame || frame.sequence === this.lastSequence) return;
    // Anderer Aufbau: alte Werte gehören zu anderen Kanälen.
    if (frame.channels.length !== this.channels || frame.sampleRate !== this.sampleRate) {
      this.clear(); this.channels = frame.channels.length; this.sampleRate = frame.sampleRate;
    }
    this.lastSequence = frame.sequence;
    let s = this.seconds.at(-1);
    if (!s || s.frames >= this.sampleRate) {
      const n = this.channels;
      s = { peak: new Float32Array(n), energy: new Float64Array(n), clip: new Uint8Array(n), off: new Uint8Array(n), frames: 0, underruns: 0, latencyMs: null };
      this.seconds.push(s);
      if (this.seconds.length > METER_HISTORY_S) this.seconds.shift();
    }
    frame.channels.forEach((c, i) => {
      s.peak[i] = Math.max(s.peak[i], c.peak);
      s.energy[i] += c.rms * c.rms * frame.frameLength;
      if (c.clipped) s.clip[i] = 1;
      if (c.disconnected || c.unassigned) s.off[i] = 1;
    });
    s.frames += frame.frameLength;
    s.underruns += frame.underruns ?? 0;
    if (typeof frame.latencyMs === 'number') s.latencyMs = Math.max(s.latencyMs ?? 0, frame.latencyMs);
  }

  snapshot(): MeterHistorySnapshot {
    const list = this.seconds, frames = list.reduce((a, s) => a + s.frames, 0);
    const latencies = list.flatMap((s) => (s.latencyMs === null ? [] : [s.latencyMs]));
    return {
      seconds: list.length, sampleRate: this.sampleRate,
      underruns: list.reduce((a, s) => a + s.underruns, 0),
      maxLatencyMs: latencies.length ? Math.round(Math.max(...latencies)) : null,
      channels: Array.from({ length: this.channels }, (_, c) => ({
        peaksDb: [...new Array<null>(METER_HISTORY_S - list.length).fill(null), ...list.map((s) => db(s.peak[c]))],
        maxPeakDb: list.length ? db(Math.max(...list.map((s) => s.peak[c]))) : null,
        rmsDb: frames ? db(Math.sqrt(list.reduce((a, s) => a + s.energy[c], 0) / frames)) : null,
        clippedSeconds: list.reduce((a, s) => a + s.clip[c], 0),
        disconnectedSeconds: list.reduce((a, s) => a + s.off[c], 0),
      })),
    };
  }
}

/** Diagnose als CSV (ausdrücklicher Nutzerexport). `ids` = Lautsprecher je Messkanal. */
export function meterHistoryToCsv(h: MeterHistorySnapshot, ids: readonly string[], room: { widthM: number; depthM: number; revision: number }): string {
  return [
    `# spatialMONK Diagnose; ${h.seconds} s gemessen; ${h.sampleRate} Hz; Raum ${room.widthM} x ${room.depthM} m Rev. ${room.revision}; ` +
      `Underruns ${h.underruns}; größter Anzeigeverzug ${h.maxLatencyMs ?? '-'} ms; Messpunkt vor dem Gerät`,
    ['Lautsprecher', 'Spitze_dBFS', 'Mittel_dBFS', 'Sek_uebersteuert', 'Sek_getrennt',
      ...Array.from({ length: METER_HISTORY_S }, (_, i) => `Spitze_vor_${METER_HISTORY_S - i}s`)].join(','),
    ...h.channels.map((c, i) => [ids[i] ?? `Kanal ${i + 1}`, c.maxPeakDb ?? '', c.rmsDb ?? '', c.clippedSeconds, c.disconnectedSeconds,
      ...c.peaksDb.map((p) => p ?? '')].join(',')),
  ].join('\n') + '\n';
}

export const meterHistoryFileName = (d = new Date()) => `spatialmonk-diagnose-${d.toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
