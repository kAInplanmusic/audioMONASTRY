/**
 * Statisches Sprachmodell für die KI-Simulation (kein Netz, keine GPU, keine Abhängigkeit).
 *
 * Daten: services/semantic-lexicon/lexicon.bin, gebaut von scripts/build-semantic-lexicon.py aus
 * potion-multilingual-128M (MIT). Ein Satzvektor ist das normierte Mittel seiner Wortteil-Vektoren;
 * deutsche und englische Sätze gleicher Bedeutung liegen nah beieinander.
 *
 * Reine Logik ohne Dateizugriff. Die Daten lädt nur der Server (server/aiSimulation.ts), nie das Bundle.
 */
const MAX_PIECE_CHARS = 24;
const UNKNOWN_SCORE = -25;

export class SemanticLexicon {
  private readonly pieces = new Map<string, number>();
  private readonly scores: Float32Array;
  private readonly scales: Float32Array;
  private readonly matrix: Int8Array;
  readonly dimensions: number;

  constructor(source: Uint8Array) {
    // Kopie: Bei einem Node-Buffer teilt slice() den Speicher, die Typ-Arrays unten brauchen eigenen.
    const data = new Uint8Array(source);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (new TextDecoder().decode(data.subarray(0, 4)) !== 'SLX1') throw new Error('Unbekanntes Lexikon-Format');
    const count = view.getUint32(4, true);
    this.dimensions = view.getUint32(8, true);
    const decoder = new TextDecoder();
    let offset = 12;
    for (let i = 0; i < count; i++) {
      const length = data[offset++];
      this.pieces.set(decoder.decode(data.subarray(offset, offset + length)), i);
      offset += length;
    }
    if (data.byteLength !== offset + count * (8 + this.dimensions)) throw new Error('Lexikon unvollständig');
    this.scores = new Float32Array(data.slice(offset, offset + count * 4).buffer);
    this.scales = new Float32Array(data.slice(offset + count * 4, offset + count * 8).buffer);
    this.matrix = new Int8Array(data.slice(offset + count * 8).buffer);
  }

  /** Unigram-Zerlegung (Viterbi) wie im Quellmodell; unbekannte Zeichen werden übersprungen. */
  tokenize(text: string): number[] {
    const ids: number[] = [];
    for (const word of text.normalize('NFKC').toLowerCase().trim().split(/\s+/)) {
      if (!word) continue;
      const chars = [...`▁${word}`].slice(0, 64);
      const best = new Float64Array(chars.length + 1).fill(-Infinity);
      const from = new Int32Array(chars.length + 1);
      const via = new Int32Array(chars.length + 1).fill(-1);
      best[0] = 0;
      for (let end = 1; end <= chars.length; end++) {
        for (let start = Math.max(0, end - MAX_PIECE_CHARS); start < end; start++) {
          if (best[start] === -Infinity) continue;
          const id = this.pieces.get(chars.slice(start, end).join(''));
          const score = best[start] + (id !== undefined ? this.scores[id] : end - start === 1 ? UNKNOWN_SCORE : -Infinity);
          if (score > best[end]) { best[end] = score; from[end] = start; via[end] = id ?? -1; }
        }
      }
      const found: number[] = [];
      for (let end = chars.length; end > 0; end = from[end]) if (via[end] >= 0) found.push(via[end]);
      ids.push(...found.reverse());
    }
    return ids;
  }

  /** Normierter Satzvektor; leerer oder unbekannter Text ergibt den Nullvektor. */
  embed(text: string): Float32Array {
    const out = new Float32Array(this.dimensions);
    for (const id of this.tokenize(text)) {
      const base = id * this.dimensions, scale = this.scales[id];
      for (let d = 0; d < this.dimensions; d++) out[d] += this.matrix[base + d] * scale;
    }
    let norm = 0;
    for (const v of out) norm += v * v;
    norm = Math.sqrt(norm);
    if (norm > 0) for (let d = 0; d < out.length; d++) out[d] /= norm;
    return out;
  }
}

/** Skalarprodukt zweier normierter Vektoren = Kosinus-Ähnlichkeit. */
export function cosine(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
