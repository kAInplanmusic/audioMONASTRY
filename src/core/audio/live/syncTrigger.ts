/**
 * Sample-accurate SYNC trigger helper.
 *
 * Computes the integer sample offset from the current transport position
 * to the next main-beat (bar) boundary. The audio worklet consumes this
 * value as `startSample` in `V2SampleTriggerOptions` so the start lands
 * on the exact sample inside the next render block.
 *
 * See: V2SinkEngine.triggerSample, V2_UI_VERKABELUNG.md §3, issue #134.
 */
import { nextBarsBoundary, sixteenthToSeconds, tempoSegments, type TempoSegment } from './meter';

export interface SyncTriggerPlan {
  /** Absolute 16th of the next bar boundary. */
  targetSixteenth: number;
  /** Integer sample offset from now to that boundary (at the given sample rate). */
  startSample: number;
  /** Seconds until the boundary (for diagnostics). */
  delaySec: number;
}

/**
 * Plan a sample-accurate start on the next main bar.
 *
 * @param currentSixteenth current transport position in absolute 16ths
 * @param sampleRate audio context sample rate
 * @param bpm current BPM (used when no tempo map is supplied)
 * @param timeSig time signature (default 4/4)
 * @param segments optional tempo map segments
 */
export function planSyncTrigger(
  currentSixteenth: number,
  sampleRate: number,
  bpm = 120,
  timeSig = '4/4',
  segments?: readonly TempoSegment[],
): SyncTriggerPlan {
  const segs = segments ?? tempoSegments([], bpm, timeSig);
  const target = nextBarsBoundary(Math.max(0, currentSixteenth), 1, segs);
  const nowSec = sixteenthToSeconds(currentSixteenth, segs);
  const targetSec = sixteenthToSeconds(target, segs);
  const delaySec = Math.max(0, targetSec - nowSec);
  const startSample = Math.round(delaySec * sampleRate);
  return { targetSixteenth: target, startSample, delaySec };
}
