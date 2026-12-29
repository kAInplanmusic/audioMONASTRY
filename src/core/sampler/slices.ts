/**
 * syntisamplerMONK · Samples in Slices teilen
 * ===========================================
 * `equalSlices` teilt gleichmäßig, `transientSlices` sucht Anschläge
 * (Energieanstieg des höhenbetonten Signals, wandernde Schwelle). Beide liefern
 * Grenzen 0..1 innerhalb von `from..to`, die erste ist immer `from`, die letzte
 * `to`. Rechnet beim Antippen im Haupt-Thread, nie im Audio-Thread.
 */
export type SliceMode = 'auto' | 2 | 4 | 8 | 16;

const HOP_SECONDS = 0.004;
/** Zwei Anschläge näher beieinander gelten als einer. */
const MIN_GAP_SECONDS = 0.05;

/** Nächster Nulldurchgang (±2 ms), damit Schnitte nicht knacken. */
function snap(x: Float32Array, at: number, sampleRate: number): number {
  const reach = Math.round(sampleRate * 0.002);
  for (let d = 0; d <= reach; d++) {
    for (const i of [at - d, at + d]) {
      if (i > 0 && i < x.length && (x[i - 1] <= 0) !== (x[i] <= 0)) return i;
    }
  }
  return at;
}

export function equalSlices(count: number, from = 0, to = 1): number[] {
  return Array.from({ length: count + 1 }, (_, i) => from + ((to - from) * i) / count);
}

export function transientSlices(left: Float32Array, sampleRate: number, max = 16, from = 0, to = 1): number[] {
  const start = Math.floor(from * left.length), end = Math.ceil(to * left.length);
  const hop = Math.max(16, Math.round(HOP_SECONDS * sampleRate));
  const frames = Math.floor((end - start) / hop);
  if (frames < 4) return [from, to];
  const energy = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = start + f * hop, stop = i + hop; i < stop; i++) {
      const x = left[i];
      const d = x - (i > 0 ? left[i - 1] : 0);
      e += x * x * 0.2 + d * d;
    }
    energy[f] = Math.log10(1e-7 + e / hop);
  }
  const rise = new Float64Array(frames);
  for (let f = 2; f < frames; f++) rise[f] = Math.max(0, energy[f] - (energy[f - 1] + energy[f - 2]) / 2);
  const gap = Math.ceil((MIN_GAP_SECONDS * sampleRate) / hop);
  const hits: { at: number; strength: number }[] = [];
  for (let f = 2; f < frames; f++) {
    let sum = 0, n = 0, top = true;
    for (let k = Math.max(0, f - 25); k < Math.min(frames, f + 25); k++) { sum += rise[k]; n++; }
    for (let k = Math.max(0, f - 3); k <= Math.min(frames - 1, f + 3); k++) if (rise[k] > rise[f] || (rise[k] === rise[f] && k < f)) top = false;
    // Mindestens etwa 4 dB Sprung und deutlich über dem Umfeld.
    if (!top || rise[f] < 0.4 || rise[f] < (sum / n) * 3) continue;
    const last = hits[hits.length - 1];
    if (last && f - last.at < gap) { if (rise[f] > last.strength) { last.at = f; last.strength = rise[f]; } continue; }
    hits.push({ at: f, strength: rise[f] });
  }
  // Zu viele Treffer: die stärksten behalten.
  const kept = hits.filter((h) => h.at * hop > MIN_GAP_SECONDS * sampleRate)
    .sort((a, b) => b.strength - a.strength).slice(0, Math.max(0, max - 1)).sort((a, b) => a.at - b.at);
  const cuts = kept.map(({ at }) => {
    // Genaue Stelle: erstes Sample im Fenster, das ein Viertel der Spitze erreicht, dann zum Nulldurchgang davor.
    const lo = start + (at - 1) * hop, hi = Math.min(left.length, start + (at + 1) * hop);
    let peak = 0;
    for (let i = lo; i < hi; i++) peak = Math.max(peak, Math.abs(left[i]));
    let i = lo;
    while (i < hi && Math.abs(left[i]) < peak * 0.25) i++;
    return snap(left, Math.max(start + 1, i - Math.round(sampleRate * 0.0005)), sampleRate) / left.length;
  });
  return [from, ...cuts, to];
}

export function sliceBounds(mode: SliceMode, left: Float32Array, sampleRate: number, from: number, to: number): number[] {
  return mode === 'auto' ? transientSlices(left, sampleRate, 16, from, to) : equalSlices(mode, from, to);
}
