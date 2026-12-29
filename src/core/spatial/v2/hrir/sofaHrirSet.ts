/**
 * spatialMONK · eigenes Kopfprofil aus einer SOFA-Datei (AES69, SimpleFreeFieldHRIR).
 *
 * Nutzt die Messrichtungen auf Ohrhöhe und rechnet daraus 72 Richtungen im
 * 5°-Raster. Beide Ohren bleiben, wie sie gemessen sind (keine Spiegelung).
 * Zwischen zwei Messrichtungen werden Ankunftszeit und Verlauf getrennt
 * gemittelt, sonst entstünden Kammfilter. Gemeinsame Vorlaufzeit fällt weg,
 * der Klangpegel wird wie beim Standardkopf auf Diffusfeld = 1 gesetzt.
 * Läuft nur im Steuerpfad (Haupt-Thread).
 */
import { resampleKernel, type HrirSet } from './hrirSet';

/** Ausschnitt der HDF5-Bibliothek, den wir brauchen. */
interface SofaDataset { shape: number[]; value: ArrayLike<number>; attrs: Record<string, unknown> }
export interface SofaSource { keys: string[]; attrs: Record<string, unknown>; get(name: string): unknown }

const STEP_DEG = 5;
const DIRECTIONS = 360 / STEP_DEG;
/** Größte Lücke zwischen zwei Messrichtungen auf Ohrhöhe. */
const MAX_GAP_DEG = 20;
const MAX_ELEVATION_DEG = 10;
/** Länge der Faltung: 5,3 ms (256 Werte bei 48 kHz) fassen Kopf und Ohrmuschel. */
const KERNEL_S = 256 / 48000;
const PRE_ROLL_S = 0.0002;

const text = (v: unknown): string => (typeof v === 'string' ? v.replace(/\0+$/, '') : Array.isArray(v) ? text(v[0]) : '');

function dataset(file: SofaSource, name: string): SofaDataset {
  const d = file.keys.includes(name) ? file.get(name) as SofaDataset : null;
  // `value` entpackt bei jedem Zugriff neu: genau einmal lesen.
  const value = d?.shape ? d.value : null;
  if (!d || !value) throw new Error(`In der Datei fehlt „${name}“`);
  return { shape: d.shape, value, attrs: d.attrs };
}

/** Erste Überschreitung von 20 % der Spitze. */
function onsetOf(x: Float32Array): number {
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const at = x.findIndex((v) => Math.abs(v) >= peak * 0.2);
  return peak > 0 ? at : -1;
}

/** `own`: Einsatz im Verlauf; `onset`: Ankunft einschließlich der Verzögerung aus der Datei. */
interface Measured { az: number; ears: [Float32Array, Float32Array]; own: number[]; onset: number[] }

export function hrirSetFromSofa(file: SofaSource, sampleRate: number): HrirSet {
  // Dateien mit vielen Angaben legen sie in einer Form ab, die der Leser nicht kennt:
  // dann entscheidet der Aufbau (Data.IR gibt es nur bei Impulsantworten).
  const kind = text(file.attrs.Conventions), dataType = text(file.attrs.DataType);
  if (kind ? kind !== 'SOFA' : !file.keys.includes('Data.IR') || !file.keys.includes('SourcePosition')) throw new Error('Das ist keine SOFA-Datei');
  if (dataType && dataType !== 'FIR') throw new Error('Nur SOFA-Dateien mit Impulsantworten (FIR) sind nutzbar');
  const ir = dataset(file, 'Data.IR');
  const [m, r, n] = ir.shape;
  if (ir.shape.length !== 3 || r !== 2 || !(m >= 8) || !(n >= 32) || ir.value.length !== m * r * n) throw new Error('Die Datei enthält keine Messung für zwei Ohren');
  const rateSet = dataset(file, 'Data.SamplingRate');
  const rate = Number(rateSet.value[0]);
  if (!(rate >= 8000 && rate <= 192000)) throw new Error('Unbekannte Abtastrate in der Datei');

  const pos = dataset(file, 'SourcePosition');
  if (pos.shape[0] !== m || pos.shape[1] !== 3) throw new Error('Die Messrichtungen fehlen');
  const cartesian = /cartesian/i.test(text(pos.attrs.Type));
  // SOFA zählt gegen den Uhrzeiger (+90° = links), das Studio im Uhrzeiger.
  const directions = Array.from({ length: m }, (_, i) => {
    const [a, b, c] = [pos.value[i * 3], pos.value[i * 3 + 1], pos.value[i * 3 + 2]].map(Number);
    const ccw = cartesian ? Math.atan2(b, a) * 180 / Math.PI : a;
    const el = cartesian ? Math.atan2(c, Math.hypot(a, b)) * 180 / Math.PI : b;
    return { i, az: ((-ccw % 360) + 360) % 360, el };
  });
  const level = Math.min(...directions.map((d) => Math.abs(d.el)));
  if (!(level <= MAX_ELEVATION_DEG)) throw new Error('Keine Messung auf Ohrhöhe gefunden');

  // Ohr 0 ist links; einzelne Dateien führen die Empfänger umgekehrt.
  const ears = file.keys.includes('ReceiverPosition') ? dataset(file, 'ReceiverPosition') : null;
  const receiverY = ears && /cartesian/i.test(text(ears.attrs.Type)) ? Number(ears.value[1]) : 0;
  const swap = receiverY < 0;
  const delay = file.keys.includes('Data.Delay') ? dataset(file, 'Data.Delay') : null;
  const delayAt = (i: number, ear: number): number => {
    if (!delay || delay.shape[1] !== 2) return 0;
    const v = Number(delay.value[(delay.shape[0] === m ? i : 0) * 2 + ear]);
    return Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0;
  };

  const ring: Measured[] = [];
  for (const d of directions.filter((x) => Math.abs(Math.abs(x.el) - level) < 0.5).sort((a, b) => a.az - b.az)) {
    if (ring.length && d.az - ring[ring.length - 1].az < 0.05) continue;
    const kernels = [0, 1].map((ear) => {
      const source = swap ? 1 - ear : ear;
      const out = new Float32Array(n);
      for (let k = 0; k < n; k++) out[k] = Number(ir.value[(d.i * 2 + source) * n + k]);
      if (!out.every(Number.isFinite)) throw new Error('Die Messung enthält ungültige Werte');
      return out;
    }) as [Float32Array, Float32Array];
    const own = kernels.map(onsetOf);
    if (own.some((o) => o < 0)) continue;
    ring.push({ az: d.az, ears: kernels, own, onset: own.map((o, ear) => o + delayAt(d.i, swap ? 1 - ear : ear)) });
  }
  if (ring.length < 2) throw new Error('Zu wenige Messrichtungen auf Ohrhöhe');
  ring.forEach((a, i) => {
    const gap = (ring[(i + 1) % ring.length].az - a.az + 360) % 360;
    if (gap > MAX_GAP_DEG) throw new Error(`Zwischen zwei Messrichtungen fehlen ${Math.round(gap)}°`);
  });

  const preRoll = Math.ceil(PRE_ROLL_S * rate);
  const first = Math.min(...ring.flatMap((x) => x.onset)) - preRoll;
  const length = Math.ceil(KERNEL_S * rate);
  /** Verlauf relativ zum Einsatz (k = 0). */
  const at = (x: Measured, ear: number, k: number): number => x.ears[ear][k + x.own[ear]] ?? 0;

  const kernels: [Float32Array, Float32Array][] = [];
  for (let step = 0; step < DIRECTIONS; step++) {
    const az = step * STEP_DEG;
    let hi = ring.findIndex((x) => x.az >= az);
    if (hi < 0) hi = 0;
    const b = ring[hi], a = ring[(hi - 1 + ring.length) % ring.length];
    const span = (b.az - a.az + 360) % 360 || 360, f = ((az - a.az + 360) % 360) / span;
    kernels.push([0, 1].map((ear) => {
      const start = Math.round(a.onset[ear] + (b.onset[ear] - a.onset[ear]) * f) - first;
      const out = new Float32Array(length);
      for (let k = 0; k < length; k++) out[k] = at(a, ear, k - start) * (1 - f) + at(b, ear, k - start) * f;
      return out;
    }) as [Float32Array, Float32Array]);
  }

  const taps = Math.ceil(KERNEL_S * sampleRate);
  // Immer über den Umrechner: er blendet auch das Ende der Messung aus.
  const converted = kernels.map((pair) => pair.map((k) => resampleKernel(k, rate, sampleRate, taps)) as [Float32Array, Float32Array]);
  let energy = 0;
  for (const pair of converted) for (const k of pair) for (const v of k) energy += v * v;
  const gain = 1 / Math.sqrt(energy / (2 * DIRECTIONS));
  for (const pair of converted) for (const k of pair) for (let i = 0; i < k.length; i++) k[i] *= gain;
  return { sampleRate, taps, stepDeg: STEP_DEG, fullCircle: true, kernels: converted };
}
