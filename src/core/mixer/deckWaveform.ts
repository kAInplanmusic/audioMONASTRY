/**
 * Titel-Wellenform für die Decks: Spitzenwerte in drei Bändern (Bass, Mitten, Höhen).
 * Rechnet in kleinen Häppchen im UI-Thread; der Ton läuft im Worklet und bleibt unberührt.
 */
export const WAVE_RATE = 100; // Spalten je Sekunde
export interface DeckWave { columns: number; low: Uint8Array; mid: Uint8Array; high: Uint8Array; /** Bis hier gerechnet. */ done: number }
type WaveSource = Pick<AudioBuffer, 'length' | 'sampleRate' | 'getChannelData'>;

const cache = new WeakMap<object, DeckWave>();

/** Rechnet Spalten [from, to) und merkt sich den Filterstand dazwischen. */
function createAnalyser(src: WaveSource, wave: DeckWave): (from: number, to: number) => void {
  const data = src.getChannelData(0), step = src.sampleRate / WAVE_RATE;
  const kLow = 1 - Math.exp((-2 * Math.PI * 180) / src.sampleRate), kMid = 1 - Math.exp((-2 * Math.PI * 2500) / src.sampleRate);
  let lp = 0, mp = 0;
  const byte = (v: number) => Math.min(255, Math.round(v * 255));
  return (from, to) => {
    for (let c = from; c < to; c += 1) {
      let l = 0, m = 0, h = 0;
      for (let i = Math.floor(c * step), end = Math.min(data.length, Math.floor((c + 1) * step)); i < end; i += 1) {
        const x = data[i];
        lp += kLow * (x - lp); mp += kMid * (x - mp);
        const a = Math.abs(lp), b = Math.abs(mp - lp), d = Math.abs(x - mp);
        if (a > l) l = a; if (b > m) m = b; if (d > h) h = d;
      }
      wave.low[c] = byte(l); wave.mid[c] = byte(m); wave.high[c] = byte(h);
    }
    wave.done = to;
  };
}

export function deckWave(src: WaveSource): DeckWave {
  const hit = cache.get(src);
  if (hit) return hit;
  const columns = Math.max(1, Math.ceil((src.length / src.sampleRate) * WAVE_RATE));
  const wave: DeckWave = { columns, low: new Uint8Array(columns), mid: new Uint8Array(columns), high: new Uint8Array(columns), done: 0 };
  cache.set(src, wave);
  const run = createAnalyser(src, wave);
  const chunk = () => {
    run(wave.done, Math.min(columns, wave.done + 8 * WAVE_RATE));
    if (wave.done < columns) setTimeout(chunk, 0);
  };
  chunk();
  return wave;
}

/** Beat-Linien zwischen zwei Zeitpunkten; `bar` = Taktanfang. */
export function beatsBetween(bpm: number, firstBeatSec: number, from: number, to: number, beatsPerBar = 4): { at: number; bar: boolean }[] {
  if (!(bpm > 20) || !(to > from)) return [];
  const len = 60 / bpm, out: { at: number; bar: boolean }[] = [];
  for (let n = Math.ceil((from - firstBeatSec) / len); firstBeatSec + n * len < to && out.length < 400; n += 1) {
    out.push({ at: firstBeatSec + n * len, bar: ((n % beatsPerBar) + beatsPerBar) % beatsPerBar === 0 });
  }
  return out;
}
