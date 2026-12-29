/**
 * Demo-Bewegung im eigenen 3D-Monitor – für jeden Nutzer, nicht nur den Halter.
 * Der Stand liegt in der Session, die Zeit läuft auf der eigenen Audio-Uhr.
 * Der Bus vergisst Bahnen bei jedem Neuaufbau: danach `reset()` rufen.
 */
import { demoPositionAt, normalizeDemoMotion, withRecordedPath, type DemoMotionState } from '../../core/spatial/v2/demoMotion';
import { planRoomLayout, type SpatialRoomSetup } from '../../core/spatial/v2/roomSetup';
import type { MotionPath } from '../../core/spatial/v2/motionPath';
import type { SpatialVec2 } from '../../core/spatial/v2/model';
import type { V2Channel } from '../../core/audio/V2StudioGraph';
import type { V2LiveSink } from '../../core/audio/backends/V2LiveSink';

const isBusTrack = (id: string | null | undefined): id is V2Channel => /^channel[1-8]$/.test(id ?? '');

/** Kurzes Kennzeichen statt bis zu 36000 Punkten im Vergleich. */
const pathStamp = (p: MotionPath | undefined) => p ? [p.duration, p.points.length, p.points[p.points.length >> 1], p.points[p.points.length - 1]] : null;

export class SpatialDemoFollower {
  private key = '';
  private track: V2Channel | null = null;
  private demo: DemoMotionState = normalizeDemoMotion(null);

  reset(): void { this.key = ''; this.track = null; }

  /** Stand an den Bus geben; `true`, wenn sich etwas geändert hat. */
  update(sink: Pick<V2LiveSink, 'setSpatialDemoMotion'>, raw: unknown, room: SpatialRoomSetup, audioTime: number, serverNowMs: number,
    recorded?: unknown): boolean {
    const demo = withRecordedPath(normalizeDemoMotion(raw), recorded);
    const size = { widthM: room.widthM, depthM: room.depthM };
    const key = JSON.stringify([{ ...demo, path: undefined }, size, pathStamp(demo.path)]);
    if (key === this.key) return false;
    this.key = key; this.demo = demo;
    const next = demo.kind !== 'off' && isBusTrack(demo.sourceId) ? demo.sourceId : null;
    if (this.track && this.track !== next) sink.setSpatialDemoMotion(this.track, null, null);
    if (next) sink.setSpatialDemoMotion(next, demo, size, audioTime - (serverNowMs - demo.startedAtMs) / 1000);
    this.track = next;
    return true;
  }

  /** Fester Ort der Demo „Solo-Lautsprecher“ (keine Bahn, daher als Position). */
  fixedPosition(track: string, room: SpatialRoomSetup): SpatialVec2 | null {
    return this.demo.kind === 'solo' && this.track === track ? demoPositionAt(this.demo, room, 0, planRoomLayout(room).speakers) : null;
  }
}
