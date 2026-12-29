/**
 * spatialMONK · Rendern ohne Gerät (TODO 5.3) und deterministische Testspuren (5.1).
 *
 * Gleiche Rechnung wie live: `V2PreStereoSpatialBus` (Panning, Demo-Bahn, Mute/Solo)
 * → `VirtualSpatialOutputWriter` (Zuordnung, Bass-Management). Nur der Takt ist
 * kein Audiogerät, deshalb ist das Ergebnis bei gleichem Raum immer bitgleich.
 */
import type { V2Channel } from '../../audio/V2StudioGraph';
import { subAssignmentForPlan } from './bassManagement';
import type { DemoMotionState } from './demoMotion';
import type { WavSpeaker } from './multichannelWav';
import { resolveRoomOutputRouting } from './outputAdapter';
import { roomMonitorPlan } from './roomMonitorPlan';
import type { SpatialRoomSetup } from './roomSetup';
import { V2PreStereoSpatialBus, type SpatialTapSource } from './v2PreStereoSpatialBus';
import { createVirtualSpatialOutputRing, virtualOutputRouting, VirtualSpatialOutputWriter, virtualSpatialOutputLayout, VSO_BLOCK } from './virtualSpatialOutput';

const TRACK: V2Channel = 'channel1';
const RATE = 48000;

/** Kanalbeschreibung des virtuellen Ausgangs in Dateireihenfolge. */
export function outputSpeakers(room: SpatialRoomSetup): WavSpeaker[] {
  const p = roomMonitorPlan(room);
  if (!p) throw new Error('Raumplan ungültig');
  const map = virtualOutputRouting(resolveRoomOutputRouting(p, p.count), p.count);
  const listener = p.plan.listenerM;
  return virtualSpatialOutputLayout(p.count, p.plan.subwoofers.length).map((c): WavSpeaker => {
    const bus = map.indexOf(c.device);
    const at = c.role === 'subwoofer' ? p.plan.subwoofers[c.device - p.count].positionM : p.plan.satellites[bus]?.positionM;
    const x = (at?.x ?? 0) - listener.x, y = (at?.y ?? 0) - listener.y;
    return { label: c.label, role: c.role, azimuthDeg: (Math.atan2(x, y) * 180 / Math.PI + 360) % 360, distanceM: Math.hypot(x, y) };
  });
}

/** Deterministisches Rauschen (xorshift32), −20 dBFS RMS, gleichverteilt. */
export function testNoise(frames: number, seed = 0x5eed): Float32Array {
  const out = new Float32Array(frames);
  let s = seed | 0;
  for (let i = 0; i < frames; i++) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    out[i] = s / 0x80000000 * 0.1 * Math.sqrt(3);
  }
  return out;
}

/** Eine Monoquelle entlang der Demo-Bahn durch den Raum; planare Ausgangskanäle. */
export function renderMotionOffline(room: SpatialRoomSetup, motion: DemoMotionState, source: Float32Array): Float32Array[] {
  const p = roomMonitorPlan(room);
  if (!p) throw new Error('Raumplan ungültig');
  const subs = p.plan.subwoofers.length;
  const tap = new Float32Array(VSO_BLOCK);
  const studio: SpatialTapSource = {
    monitorPlan: { mainMonitorGain: 1, cueGain: 0 },
    gains: new Map([[TRACK, { outputs: [{ buffer: [tap] }] }]]), cueGains: new Map(),
  };
  const bus = new V2PreStereoSpatialBus(p.plan);
  bus.setChannelGains(p.channelGains, RATE);
  bus.setDemoMotion(TRACK, motion, room, 0, RATE);
  const out = new VirtualSpatialOutputWriter(createVirtualSpatialOutputRing(p.count, subs, RATE, false, 2));
  out.setRouting(virtualOutputRouting(resolveRoomOutputRouting(p, p.count), p.count));
  out.setChannelGates(p.channelGains);
  out.setSubAssignment(subAssignmentForPlan(p.plan));
  out.reset();
  const blocks = Math.ceil(source.length / VSO_BLOCK);
  const file = Array.from({ length: p.count + subs }, () => new Float32Array(blocks * VSO_BLOCK));
  for (let b = 0; b < blocks; b++) {
    tap.fill(0); tap.set(source.subarray(b * VSO_BLOCK, (b + 1) * VSO_BLOCK));
    out.process(bus.renderFromProcessedGraph(studio, VSO_BLOCK), (b + 1) * VSO_BLOCK);
    for (let c = 0; c < file.length; c++) file[c].set(out.device[c], b * VSO_BLOCK);
  }
  return file;
}

/**
 * Kanal-ID: jeder Ausgang der Reihe nach, alle anderen still. Kanal n piept
 * n-mal an, damit man die Nummer hört: volle Zehner tief, Einer hoch. −20 dBFS.
 */
export function renderChannelIdTrack(speakers: readonly WavSpeaker[]): Float32Array[] {
  const beep = Math.round(RATE * 0.05), gap = Math.round(RATE * 0.05), pause = Math.round(RATE * 0.4);
  const beeps = speakers.map((_, c) => Math.floor((c + 1) / 10) + (c + 1) % 10);
  const total = beeps.reduce((s, n) => s + n * (beep + gap) + pause, 0);
  const fade = Math.round(RATE * 0.005);
  const file = speakers.map(() => new Float32Array(total));
  let at = 0;
  speakers.forEach((s, c) => {
    const tens = Math.floor((c + 1) / 10);
    for (let k = 0; k < beeps[c]; k++, at += beep + gap) {
      // Subs hören keine 1 kHz.
      const hz = s.role === 'subwoofer' ? (k < tens ? 40 : 60) : k < tens ? 500 : 1000;
      for (let i = 0; i < beep; i++)
        file[c][at + i] = 0.1 * Math.sin(2 * Math.PI * hz * i / RATE) * Math.min(1, i / fade, (beep - i) / fade);
    }
    at += pause;
  });
  return file;
}
export const OFFLINE_SAMPLE_RATE = RATE;
