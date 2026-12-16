/**
 * audioMONASTRY · VisualMONK – kleine deterministische Zufallshilfen (V8)
 * =======================================================================
 * Alle V8-Entscheidungen des automatischen Regisseurs sind „geseedet": gleicher Seed + gleiche Eingaben = gleiche Wahl,
 * ein anderer Track (anderer Seed) = andere Handschrift. Keine Math.random, kein Zustand außerhalb der Aufrufer.
 */

/** FNV-1a über Seed und Text → uint32. */
export function hashU32(seed: number, text: string): number {
  let h = (2166136261 ^ (seed | 0)) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  // Finalizer (Avalanche), damit ähnliche Texte weit auseinander liegen.
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Wert 0 ≤ x < 1 aus Seed und Text. */
export function hash01(seed: number, text: string): number {
  return hashU32(seed, text) / 4294967296;
}

/** mulberry32: schneller Zufallsstrom 0 ≤ x < 1. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Gewichtete Wahl; `r` ∈ [0,1). */
export function pickWeighted<T>(items: ReadonlyArray<readonly [T, number]>, r: number): T {
  let total = 0;
  for (const [, w] of items) total += Math.max(0, w);
  if (!(total > 0)) return items[0][0];
  let x = r * total;
  for (const [item, w] of items) {
    x -= Math.max(0, w);
    if (x < 0) return item;
  }
  return items[items.length - 1][0];
}

export const clamp01 = (v: number): number => (Number.isFinite(v) ? (v < 0 ? 0 : v > 1 ? 1 : v) : 0);
export const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a || 1));
  return t * t * (3 - 2 * t);
};
