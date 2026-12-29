/**
 * audioMONASTRY · DX7-SysEx lesen und schreiben
 * ==============================================
 * Das Format ist offen dokumentiert; Parser und Schreiber sind eigene. Gelesen
 * werden Einzelklänge (155 Byte, mit oder ohne Kopf `F0 43 0n 00 01 1B`) und
 * 32er-Bänke (4096 Byte gepackt, Kopf `F0 43 0n 09 20 00`), auch mehrere
 * Blöcke hintereinander in einer Datei. Bänke lädt nur der Nutzer selbst.
 */
import type { Dx7OperatorParams, Dx7Patch } from './fmEngine';

const VOICE_BYTES = 155;
const PACKED_BYTES = 128;
const BANK_VOICES = 32;
const BANK_BYTES = PACKED_BYTES * BANK_VOICES;

const lim = (v: number, max: number): number => Math.max(0, Math.min(max, v));

function nameOf(data: Uint8Array, at: number): string {
  let s = '';
  for (let i = 0; i < 10; i++) {
    const c = data[at + i] & 0x7f;
    s += c >= 32 && c < 127 ? String.fromCharCode(c) : ' ';
  }
  return s.trim() || 'Ohne Namen';
}

const quad = (d: Uint8Array, at: number): [number, number, number, number] =>
  [lim(d[at], 99), lim(d[at + 1], 99), lim(d[at + 2], 99), lim(d[at + 3], 99)];

/** Einzelklang (155 Byte, Operator 6 zuerst). */
function parseVoice(d: Uint8Array, at: number): Dx7Patch {
  const operators: Dx7OperatorParams[] = [];
  for (let op = 0; op < 6; op++) {
    const o = at + (5 - op) * 21;
    operators.push({
      rates: quad(d, o), levels: quad(d, o + 4),
      breakpoint: lim(d[o + 8], 99), leftDepth: lim(d[o + 9], 99), rightDepth: lim(d[o + 10], 99),
      leftCurve: d[o + 11] & 3, rightCurve: d[o + 12] & 3,
      rateScaling: d[o + 13] & 7, ampModSens: d[o + 14] & 3, velocitySensitivity: d[o + 15] & 7,
      level: lim(d[o + 16], 99), fixed: (d[o + 17] & 1) === 1,
      coarse: d[o + 18] & 31, fine: lim(d[o + 19], 99), detune: lim(d[o + 20], 14) - 7,
    });
  }
  const g = at + 126;
  return {
    name: nameOf(d, g + 19),
    algorithm: (d[g + 8] & 31) + 1, feedback: d[g + 9] & 7, oscSync: (d[g + 10] & 1) === 1,
    transpose: lim(d[g + 18], 48) - 24,
    lfo: {
      speed: lim(d[g + 11], 99), delay: lim(d[g + 12], 99), pitchDepth: lim(d[g + 13], 99), ampDepth: lim(d[g + 14], 99),
      sync: (d[g + 15] & 1) === 1, wave: lim(d[g + 16], 5), pitchSens: d[g + 17] & 7,
    },
    pitchEg: { rates: quad(d, g), levels: quad(d, g + 4) },
    operators,
  };
}

/** Gepackten Klang einer Bank (128 Byte) auf die 155-Byte-Form bringen. */
function unpack(d: Uint8Array, at: number): Uint8Array {
  const v = new Uint8Array(VOICE_BYTES);
  for (let i = 0; i < 6; i++) {
    const s = at + i * 17, o = i * 21;
    for (let k = 0; k < 11; k++) v[o + k] = d[s + k];
    v[o + 11] = d[s + 11] & 3; v[o + 12] = (d[s + 11] >> 2) & 3;
    v[o + 13] = d[s + 12] & 7; v[o + 20] = (d[s + 12] >> 3) & 15;
    v[o + 14] = d[s + 13] & 3; v[o + 15] = (d[s + 13] >> 2) & 7;
    v[o + 16] = d[s + 14];
    v[o + 17] = d[s + 15] & 1; v[o + 18] = (d[s + 15] >> 1) & 31;
    v[o + 19] = d[s + 16];
  }
  const s = at + 102, g = 126;
  for (let k = 0; k < 8; k++) v[g + k] = d[s + k];
  v[g + 8] = d[s + 8] & 31;
  v[g + 9] = d[s + 9] & 7; v[g + 10] = (d[s + 9] >> 3) & 1;
  for (let k = 0; k < 4; k++) v[g + 11 + k] = d[s + 10 + k];
  v[g + 15] = d[s + 14] & 1; v[g + 16] = (d[s + 14] >> 1) & 7; v[g + 17] = (d[s + 14] >> 4) & 7;
  v[g + 18] = d[s + 15];
  for (let k = 0; k < 10; k++) v[g + 19 + k] = d[s + 16 + k];
  return v;
}

/** Prüfsumme: Summe aller Datenbytes plus Prüfbyte ergibt 0 (mod 128). */
function checksum(d: Uint8Array, at: number, length: number): number {
  let sum = 0;
  for (let i = 0; i < length; i++) sum += d[at + i] & 0x7f;
  return (128 - (sum & 127)) & 127;
}

/**
 * Alle Klänge einer .syx-Datei. Wirft mit verständlichem Grund, wenn nichts
 * Lesbares enthalten ist; beschädigte Blöcke (falsche Prüfsumme) werden
 * abgelehnt statt als Rauschen geladen.
 */
export function parseDx7Sysex(data: Uint8Array): Dx7Patch[] {
  const out: Dx7Patch[] = [];
  const bank = (at: number) => { for (let i = 0; i < BANK_VOICES; i++) out.push(parseVoice(unpack(data, at + i * PACKED_BYTES), 0)); };
  let broken = false;
  for (let i = 0; i + 6 < data.length; i++) {
    if (data[i] !== 0xf0 || data[i + 1] !== 0x43 || (data[i + 2] & 0x70) !== 0) continue;
    const size = data[i + 3] === 9 ? BANK_BYTES : data[i + 3] === 0 ? VOICE_BYTES : 0;
    if (!size || i + 6 + size >= data.length) { broken ||= size > 0; continue; }
    if (checksum(data, i + 6, size) !== (data[i + 6 + size] & 0x7f)) { broken = true; continue; }
    if (size === BANK_BYTES) bank(i + 6); else out.push(parseVoice(data, i + 6));
    i += 6 + size;
  }
  // Reine Daten ohne Kopf (verbreitete Rohform).
  if (out.length === 0 && !broken) {
    if (data.length === BANK_BYTES) bank(0);
    else if (data.length === VOICE_BYTES || data.length === VOICE_BYTES + 1) out.push(parseVoice(data, 0));
  }
  if (out.length === 0) throw new Error(broken ? 'SysEx-Datei ist beschädigt (Prüfsumme oder Länge).' : 'Keine DX7-Klänge in dieser Datei.');
  return out;
}

/** Einzelklang als vollständige SysEx-Nachricht (163 Byte). */
export function patchToDx7Sysex(patch: Dx7Patch): Uint8Array {
  const out = new Uint8Array(6 + VOICE_BYTES + 2);
  out.set([0xf0, 0x43, 0, 0, 1, 0x1b]);
  const at = 6;
  patch.operators.forEach((op, i) => {
    out.set([
      ...op.rates, ...op.levels, op.breakpoint, op.leftDepth, op.rightDepth, op.leftCurve, op.rightCurve,
      op.rateScaling, op.ampModSens, op.velocitySensitivity, op.level, op.fixed ? 1 : 0, op.coarse, op.fine, op.detune + 7,
    ], at + (5 - i) * 21);
  });
  const { lfo } = patch;
  out.set([
    ...patch.pitchEg.rates, ...patch.pitchEg.levels, patch.algorithm - 1, patch.feedback, patch.oscSync ? 1 : 0,
    lfo.speed, lfo.delay, lfo.pitchDepth, lfo.ampDepth, lfo.sync ? 1 : 0, lfo.wave, lfo.pitchSens, patch.transpose + 24,
  ], at + 126);
  for (let i = 0; i < 10; i++) {
    const c = patch.name.charCodeAt(i);
    out[at + 145 + i] = c >= 32 && c < 127 ? c : 32;
  }
  out[at + VOICE_BYTES] = checksum(out, at, VOICE_BYTES);
  out[at + VOICE_BYTES + 1] = 0xf7;
  return out;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const num = (v: unknown, def: number, lo: number, hi: number): number => (isNum(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : def);
const quadOf = (v: unknown, def: [number, number, number, number]): [number, number, number, number] =>
  def.map((d, i) => num(Array.isArray(v) ? v[i] : undefined, d, 0, 99)) as [number, number, number, number];
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** Grundklang: ein Sinus (Operator 1). */
export function initDx7Patch(name = 'Leer'): Dx7Patch {
  return {
    name, algorithm: 1, feedback: 0, oscSync: true, transpose: 0,
    lfo: { speed: 35, delay: 0, pitchDepth: 0, ampDepth: 0, sync: true, wave: 0, pitchSens: 3 },
    pitchEg: { rates: [99, 99, 99, 99], levels: [50, 50, 50, 50] },
    operators: Array.from({ length: 6 }, (_, i) => ({
      rates: [99, 99, 99, 80], levels: [99, 99, 99, 0], breakpoint: 39, leftDepth: 0, rightDepth: 0, leftCurve: 0, rightCurve: 0,
      rateScaling: 0, ampModSens: 0, velocitySensitivity: 2, level: i === 0 ? 99 : 0, fixed: false, coarse: 1, fine: 0, detune: 0,
    })),
  };
}

/** Session-Stand (beliebige Daten) auf einen gültigen Klang bringen. */
export function sanitizeDx7Patch(raw: unknown): Dx7Patch {
  const r = rec(raw), base = initDx7Patch(), lfo = rec(r.lfo), peg = rec(r.pitchEg);
  return {
    name: typeof r.name === 'string' ? r.name.slice(0, 24) : base.name,
    algorithm: num(r.algorithm, 1, 1, 32), feedback: num(r.feedback, 0, 0, 7), oscSync: r.oscSync !== false,
    transpose: num(r.transpose, 0, -24, 24),
    lfo: {
      speed: num(lfo.speed, 35, 0, 99), delay: num(lfo.delay, 0, 0, 99), pitchDepth: num(lfo.pitchDepth, 0, 0, 99),
      ampDepth: num(lfo.ampDepth, 0, 0, 99), sync: lfo.sync !== false, wave: num(lfo.wave, 0, 0, 5), pitchSens: num(lfo.pitchSens, 3, 0, 7),
    },
    pitchEg: { rates: quadOf(peg.rates, base.pitchEg.rates), levels: quadOf(peg.levels, base.pitchEg.levels) },
    operators: base.operators.map((d, i) => {
      const o = rec(Array.isArray(r.operators) ? r.operators[i] : undefined);
      return {
        rates: quadOf(o.rates, d.rates), levels: quadOf(o.levels, d.levels),
        breakpoint: num(o.breakpoint, 39, 0, 99), leftDepth: num(o.leftDepth, 0, 0, 99), rightDepth: num(o.rightDepth, 0, 0, 99),
        leftCurve: num(o.leftCurve, 0, 0, 3), rightCurve: num(o.rightCurve, 0, 0, 3), rateScaling: num(o.rateScaling, 0, 0, 7),
        ampModSens: num(o.ampModSens, 0, 0, 3), velocitySensitivity: num(o.velocitySensitivity, d.velocitySensitivity, 0, 7),
        level: num(o.level, d.level, 0, 99), fixed: o.fixed === true, coarse: num(o.coarse, 1, 0, 31), fine: num(o.fine, 0, 0, 99), detune: num(o.detune, 0, -7, 7),
      };
    }),
  };
}
