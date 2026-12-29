/**
 * audioMONASTRY · DX7-Algorithmen (32 Verschaltungen der 6 Operatoren)
 * =====================================================================
 * Die Verschaltung ist Faktenwissen aus dem veröffentlichten Diagramm; hier als
 * eigene Tabelle. Schreibweise je Algorithmus:
 *   `mods`     Modulatorpfade „Quelle>Ziel“, Operatoren 1..6
 *   `carriers` hörbare Operatoren
 *   `fb`       Rückkopplung „Quelle>Ziel“ (meist ein Operator auf sich selbst,
 *              bei 4 und 6 über eine Schleife)
 *
 * Frühere Fassung (bis 2026-12-29): ein Ziel je Operator. Damit waren die
 * Algorithmen mit einem Modulator für mehrere Träger (19–25) nicht darstellbar
 * und die meisten Einträge entsprachen nicht dem Diagramm.
 */
interface AlgorithmSpec { mods: string; carriers: string; fb: string }

const SPECS: readonly AlgorithmSpec[] = [
  { mods: '2>1 4>3 5>4 6>5', carriers: '1 3', fb: '6>6' },
  { mods: '2>1 4>3 5>4 6>5', carriers: '1 3', fb: '2>2' },
  { mods: '2>1 3>2 5>4 6>5', carriers: '1 4', fb: '6>6' },
  { mods: '2>1 3>2 5>4 6>5', carriers: '1 4', fb: '4>6' },
  { mods: '2>1 4>3 6>5', carriers: '1 3 5', fb: '6>6' },
  { mods: '2>1 4>3 6>5', carriers: '1 3 5', fb: '5>6' },
  { mods: '2>1 4>3 5>3 6>5', carriers: '1 3', fb: '6>6' },
  { mods: '2>1 4>3 5>3 6>5', carriers: '1 3', fb: '4>4' },
  { mods: '2>1 4>3 5>3 6>5', carriers: '1 3', fb: '2>2' },
  { mods: '2>1 3>2 5>4 6>4', carriers: '1 4', fb: '3>3' },
  { mods: '2>1 3>2 5>4 6>4', carriers: '1 4', fb: '6>6' },
  { mods: '2>1 4>3 5>3 6>3', carriers: '1 3', fb: '2>2' },
  { mods: '2>1 4>3 5>3 6>3', carriers: '1 3', fb: '6>6' },
  { mods: '2>1 4>3 5>4 6>4', carriers: '1 3', fb: '6>6' },
  { mods: '2>1 4>3 5>4 6>4', carriers: '1 3', fb: '2>2' },
  { mods: '2>1 3>1 5>1 4>3 6>5', carriers: '1', fb: '6>6' },
  { mods: '2>1 3>1 5>1 4>3 6>5', carriers: '1', fb: '2>2' },
  { mods: '2>1 3>1 4>1 5>4 6>5', carriers: '1', fb: '3>3' },
  { mods: '2>1 3>2 6>4 6>5', carriers: '1 4 5', fb: '6>6' },
  { mods: '3>1 3>2 5>4 6>4', carriers: '1 2 4', fb: '3>3' },
  { mods: '3>1 3>2 6>4 6>5', carriers: '1 2 4 5', fb: '3>3' },
  { mods: '2>1 6>3 6>4 6>5', carriers: '1 3 4 5', fb: '6>6' },
  { mods: '3>2 6>4 6>5', carriers: '1 2 4 5', fb: '6>6' },
  { mods: '6>3 6>4 6>5', carriers: '1 2 3 4 5', fb: '6>6' },
  { mods: '6>4 6>5', carriers: '1 2 3 4 5', fb: '6>6' },
  { mods: '3>2 5>4 6>4', carriers: '1 2 4', fb: '6>6' },
  { mods: '3>2 5>4 6>4', carriers: '1 2 4', fb: '3>3' },
  { mods: '2>1 4>3 5>4', carriers: '1 3 6', fb: '5>5' },
  { mods: '4>3 6>5', carriers: '1 2 3 5', fb: '6>6' },
  { mods: '4>3 5>4', carriers: '1 2 3 6', fb: '5>5' },
  { mods: '6>5', carriers: '1 2 3 4 5', fb: '6>6' },
  { mods: '', carriers: '1 2 3 4 5 6', fb: '6>6' },
];

export interface Dx7Algorithm {
  /** Je Zieloperator (0 = Operator 1) die Bitmaske seiner Modulatoren. */
  modMask: readonly number[];
  /** Bitmaske der hörbaren Operatoren. */
  carrierMask: number;
  /** Quelle und Ziel der Rückkopplung (0 = Operator 1). */
  feedbackFrom: number;
  feedbackTo: number;
  /** Zahl der Träger (Pegelausgleich). */
  carrierCount: number;
}

const pair = (s: string): [number, number] => {
  const [a, b] = s.split('>');
  return [Number(a) - 1, Number(b) - 1];
};

/** 32 Algorithmen, Index 0 = Algorithmus 1. Modulatoren haben immer die höhere Nummer. */
export const DX7_ALGORITHMS: readonly Dx7Algorithm[] = SPECS.map((spec) => {
  const modMask = [0, 0, 0, 0, 0, 0];
  for (const path of spec.mods.split(' ').filter(Boolean)) {
    const [from, to] = pair(path);
    modMask[to] |= 1 << from;
  }
  const carriers = spec.carriers.split(' ').map((c) => Number(c) - 1);
  const [feedbackFrom, feedbackTo] = pair(spec.fb);
  return {
    modMask,
    carrierMask: carriers.reduce((m, c) => m | (1 << c), 0),
    feedbackFrom,
    feedbackTo,
    carrierCount: carriers.length,
  };
});

/** Struktur-Prüfung: 32 Einträge, Träger vorhanden, nur Wege von höherer zu niedrigerer Nummer (kein Zyklus). */
export function validateDx7Algorithms(): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (DX7_ALGORITHMS.length !== 32) errors.push(`32 Algorithmen erwartet, ${DX7_ALGORITHMS.length} gefunden`);
  DX7_ALGORITHMS.forEach((alg, i) => {
    if (alg.carrierMask === 0) errors.push(`Alg ${i + 1}: kein Träger`);
    let used = alg.carrierMask;
    alg.modMask.forEach((mask, to) => {
      used |= mask;
      for (let from = 0; from <= to; from++) if (mask & (1 << from)) errors.push(`Alg ${i + 1}: Weg ${from + 1}>${to + 1}`);
    });
    if (used !== 0b111111) errors.push(`Alg ${i + 1}: Operator ohne Weg zum Ausgang`);
  });
  return { ok: errors.length === 0, errors };
}
