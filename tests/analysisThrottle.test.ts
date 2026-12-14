import { describe, expect, it } from 'vitest';
import { analyzeSamples, analyzeSamplesSync } from '../src/utils/audioAnalyzer';
import { isAnalysisBlocked, markRecordingActive, registerAnalysisBusyProbe, throttleAnalysis } from '../src/utils/analysisThrottle';

function longBuffer(sr: number, sec: number): Float32Array {
  const ch = new Float32Array(sr * sec);
  const beat = Math.round(sr * 60 / 120);
  for (let i = 0; i < ch.length; i++) {
    const env = i % beat < sr * 0.03 ? 1 : 0.05;
    ch[i] = env * Math.sin(2 * Math.PI * 220 * i / sr);
  }
  return ch;
}

describe('G6 throttleAnalysis', () => {
  const sr = 22050;
  const ch = longBuffer(sr, 60);

  it('gibt zwischen Stücken die Event-Loop frei und liefert dasselbe Ergebnis', async () => {
    const reference = analyzeSamplesSync(ch, sr, 60);
    let waits = 0;
    let chunks = 0;
    const result = await throttleAnalysis(analyzeSamples(ch, sr, 60), {
      wait: async () => { waits++; await Promise.resolve(); },
      isBlocked: () => false,
      onChunk: () => { chunks++; },
    });
    expect(chunks).toBeGreaterThan(10);
    expect(waits).toBe(chunks);
    expect(result).toEqual(reference);
  });

  it('pausiert vollständig während Wiedergabe/Aufnahme', async () => {
    let busy = true;
    let chunks = 0;
    let busyWaits = 0;
    const result = await throttleAnalysis(analyzeSamples(ch, sr, 60), {
      isBlocked: () => busy,
      onChunk: () => { chunks++; },
      wait: async (ms) => {
        if (ms === 250) { busyWaits++; expect(chunks).toBe(0); if (busyWaits === 3) busy = false; }
        await Promise.resolve();
      },
    });
    expect(busyWaits).toBe(3);
    expect(result).toEqual(analyzeSamplesSync(ch, sr, 60));
  });

  it('Aufnahme- und Transport-Proben steuern die Blockade', () => {
    expect(isAnalysisBlocked()).toBe(false);
    const stop = markRecordingActive();
    expect(isAnalysisBlocked()).toBe(true);
    stop(); stop();
    expect(isAnalysisBlocked()).toBe(false);
    let playing = true;
    const off = registerAnalysisBusyProbe(() => playing);
    expect(isAnalysisBlocked()).toBe(true);
    playing = false;
    expect(isAnalysisBlocked()).toBe(false);
    off();
  });
});
