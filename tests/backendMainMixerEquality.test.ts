import { describe, expect, it } from 'vitest';
import { BackendMainMixer } from '../server/backendMainMixer';
import { ReferenceBackendMainMixer } from './fixtures/backendMainMixerReference';

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

describe('optimised Backend-Main mixer', () => {
  it.each([1, 2, 3, 4, 5])('is bit-identical to the previous implementation on random data (seed %i)', seed => {
    const random = rng(seed);
    const fresh = new BackendMainMixer(48000), reference = new ReferenceBackendMainMixer(48000);
    const tracks = ['a', 'b', 'c', 'd'].slice(0, 1 + Math.floor(random() * 4));
    const next = new Map(tracks.map(id => [id, { frame: Math.floor(random() * 2000), sequence: 0 }]));
    for (let block = 0; block < 40; block++) {
      for (const id of tracks) {
        const state = next.get(id)!;
        // Queue a few packets ahead, some with gaps and some delivered out of order.
        const packets: Array<{ start: number; pcm: Uint8Array }> = [];
        while (state.frame < fresh.frame + 9600) {
          const frames = 1 + Math.floor(random() * 700);
          const pcm = new Uint8Array(frames * 6);
          const loud = random() < 0.2;
          for (let i = 0; i < pcm.length; i += 3) {
            const v = Math.floor((random() * 2 - 1) * (loud ? 8388608 : 3000000));
            pcm[i] = v & 255; pcm[i + 1] = (v >> 8) & 255; pcm[i + 2] = (v >> 16) & 255;
          }
          packets.push({ start: state.frame, pcm });
          state.frame += frames + (random() < 0.15 ? Math.floor(random() * 300) : 0);
        }
        if (packets.length > 1 && random() < 0.5) packets.reverse();
        for (const packet of packets) {
          const sequence = state.sequence++;
          fresh.enqueue(id, sequence, packet.start, packet.pcm); reference.enqueue(id, sequence, packet.start, packet.pcm);
        }
      }
      const frames = random() < 0.5 ? 4800 : 1 + Math.floor(random() * 4800);
      const a = fresh.mix(frames), b = reference.mix(frames);
      expect(a.pcm.equals(b.pcm)).toBe(true);
      expect(a.clippedSamples).toBe(b.clippedSamples);
      expect(a.missingSamples).toBe(b.missingSamples);
      expect([...a.missingSamplesByTrack]).toEqual([...b.missingSamplesByTrack]);
      expect(a.waveform).toEqual(b.waveform);
      if (random() < 0.05) { const id = tracks[0]; fresh.removeTrack(id); reference.removeTrack(id); next.set(id, { frame: fresh.frame + 100, sequence: next.get(id)!.sequence }); }
    }
  });
});
