/**
 * audioMONASTRY · eigene Klänge für die 6-Operatoren-FM
 * ======================================================
 * Selbst programmiert, eigene Namen. Keine Werksklänge fremder Geräte; eigene
 * Bänke lädt der Nutzer als .syx (`dx7Sysex.ts`).
 */
import type { Dx7OperatorParams, Dx7Patch } from './fmEngine';
import { initDx7Patch } from './dx7Sysex';

type Quad = [number, number, number, number];

/** Kurzform: Verhältnis (coarse, fine), Pegel, Raten, Level, Extras. */
const op = (coarse: number, fine: number, level: number, rates: Quad, levels: Quad, extra: Partial<Dx7OperatorParams> = {}): Dx7OperatorParams => ({
  rates, levels, breakpoint: 39, leftDepth: 0, rightDepth: 0, leftCurve: 0, rightCurve: 0, rateScaling: 2, ampModSens: 0,
  velocitySensitivity: 2, level, fixed: false, coarse, fine, detune: 0, ...extra,
});
const off = op(1, 0, 0, [99, 99, 99, 99], [0, 0, 0, 0]);

const patch = (name: string, algorithm: number, feedback: number, operators: Dx7OperatorParams[], extra: Partial<Dx7Patch> = {}): Dx7Patch => ({
  ...initDx7Patch(name), algorithm, feedback, operators, ...extra,
});
const vibrato = (depth: number, speed = 34, delay = 35): Dx7Patch['lfo'] =>
  ({ speed, delay, pitchDepth: depth, ampDepth: 0, sync: true, wave: 4, pitchSens: 3 });

const DECAY: Quad = [96, 34, 22, 55];
const PLUCK: Quad = [99, 52, 30, 60];
const HOLD: Quad = [80, 60, 50, 58];

export const DX7_PRESETS: readonly Dx7Patch[] = [
  // Zwei Träger-Paare plus ein glockiger Anschlag (Verhältnis 14).
  patch('Glas-Piano', 5, 3, [
    op(1, 0, 96, DECAY, [99, 88, 0, 0], { detune: 1 }), op(1, 0, 74, [95, 40, 24, 50], [99, 75, 0, 0], { velocitySensitivity: 5 }),
    op(1, 0, 94, DECAY, [99, 86, 0, 0], { detune: -2 }), op(14, 0, 62, [97, 58, 35, 60], [99, 60, 0, 0], { velocitySensitivity: 6, rightDepth: 20, rightCurve: 0 }),
    op(1, 0, 90, DECAY, [99, 80, 0, 0], { detune: 3 }), op(1, 0, 62, [95, 45, 30, 50], [99, 70, 0, 0], { velocitySensitivity: 4 }),
  ]),
  patch('Blech breit', 22, 6, [
    op(1, 0, 94, [66, 60, 60, 60], [99, 94, 92, 0], { detune: 2 }), op(1, 0, 80, [58, 40, 40, 55], [99, 85, 80, 0], { velocitySensitivity: 4 }),
    op(1, 0, 92, [64, 60, 60, 60], [99, 94, 90, 0], { detune: -3 }), op(1, 0, 92, [62, 60, 60, 60], [99, 94, 90, 0], { detune: 4 }),
    op(1, 0, 90, [64, 60, 60, 60], [99, 94, 90, 0], { detune: -1 }), op(1, 0, 78, [56, 42, 40, 55], [99, 86, 80, 0], { velocitySensitivity: 4 }),
  ], { lfo: vibrato(8) }),
  patch('Holzstab', 7, 0, [
    op(1, 0, 96, [99, 46, 40, 60], [99, 60, 0, 0], { rateScaling: 3 }), op(4, 0, 64, [99, 68, 50, 60], [99, 40, 0, 0], { velocitySensitivity: 5 }),
    op(1, 0, 90, [99, 48, 42, 60], [99, 55, 0, 0], { rateScaling: 3 }), op(10, 0, 55, [99, 74, 60, 70], [99, 30, 0, 0], { velocitySensitivity: 6 }),
    off, off,
  ]),
  patch('Schwebende Fläche', 5, 5, [
    op(1, 0, 94, [42, 50, 50, 38], [99, 96, 94, 0], { detune: 5 }), op(1, 0, 70, [36, 30, 30, 40], [99, 84, 76, 0]),
    op(1, 0, 94, [40, 50, 50, 38], [99, 96, 94, 0], { detune: -5 }), op(2, 0, 64, [34, 28, 28, 40], [99, 80, 70, 0]),
    op(2, 0, 84, [38, 50, 50, 38], [99, 94, 90, 0], { detune: 2 }), op(3, 0, 56, [30, 28, 28, 40], [99, 75, 68, 0]),
  ], { lfo: vibrato(10, 26, 50) }),
  patch('Gummi-Bass', 16, 6, [
    op(1, 0, 99, [99, 46, 30, 65], [99, 90, 70, 0]), op(1, 0, 80, [99, 58, 40, 60], [99, 60, 30, 0], { velocitySensitivity: 5 }),
    op(1, 0, 74, [99, 50, 36, 60], [99, 70, 40, 0]), op(3, 0, 56, [99, 66, 40, 60], [99, 40, 0, 0]),
    op(2, 0, 60, [99, 60, 40, 60], [99, 50, 0, 0]), op(5, 0, 58, [99, 72, 50, 60], [99, 30, 0, 0]),
  ], { transpose: -12 }),
  patch('Röhrenglocke', 5, 2, [
    op(1, 0, 94, [97, 26, 18, 30], [99, 80, 0, 0], { detune: 1 }), op(3, 50, 76, [97, 24, 18, 30], [99, 80, 0, 0], { velocitySensitivity: 3 }),
    op(1, 0, 90, [97, 26, 18, 30], [99, 78, 0, 0], { detune: -2 }), op(3, 50, 72, [97, 30, 18, 30], [99, 70, 0, 0], { velocitySensitivity: 3 }),
    op(2, 0, 74, [97, 34, 20, 30], [99, 70, 0, 0]), op(7, 7, 62, [97, 36, 24, 30], [99, 60, 0, 0], { velocitySensitivity: 4 }),
  ]),
  patch('Flötenhauch', 1, 0, [
    op(1, 0, 97, [66, 55, 50, 62], [99, 95, 93, 0]), op(1, 0, 50, [70, 50, 40, 60], [99, 80, 70, 0], { velocitySensitivity: 4 }),
    op(2, 0, 74, [60, 55, 50, 62], [99, 92, 88, 0]), op(2, 0, 44, HOLD, [99, 80, 70, 0]),
    off, off,
  ], { lfo: vibrato(14, 32, 45) }),
  patch('Zupfsaite', 18, 7, [
    op(1, 0, 98, PLUCK, [99, 75, 0, 0], { rateScaling: 3 }), op(3, 0, 62, PLUCK, [99, 55, 0, 0], { velocitySensitivity: 5 }),
    op(1, 0, 76, [99, 56, 34, 60], [99, 65, 0, 0], { velocitySensitivity: 4 }), op(5, 0, 58, [99, 64, 40, 60], [99, 45, 0, 0], { velocitySensitivity: 5 }),
    op(7, 0, 48, [99, 70, 45, 60], [99, 35, 0, 0]), off,
  ]),
  patch('Solo scharf', 2, 7, [
    op(1, 0, 98, HOLD, [99, 97, 95, 0]), op(1, 0, 82, [90, 45, 40, 60], [99, 88, 84, 0], { velocitySensitivity: 3 }),
    op(1, 0, 84, HOLD, [99, 96, 94, 0], { detune: 4 }), op(2, 0, 74, [90, 45, 40, 60], [99, 85, 80, 0]),
    op(3, 0, 58, [90, 45, 40, 60], [99, 80, 72, 0]), off,
  ], { lfo: vibrato(12, 35, 40) }),
  patch('Orgel sechsfach', 32, 2, [
    op(1, 0, 90, [95, 99, 99, 75], [99, 99, 99, 0]), op(2, 0, 84, [95, 99, 99, 75], [99, 99, 99, 0]),
    op(3, 0, 80, [95, 99, 99, 75], [99, 99, 99, 0]), op(4, 0, 74, [95, 99, 99, 75], [99, 99, 99, 0]),
    op(0, 0, 86, [95, 99, 99, 75], [99, 99, 99, 0]), op(6, 0, 70, [98, 60, 60, 75], [99, 80, 70, 0]),
  ]),
  patch('Metalltropfen', 17, 4, [
    op(1, 0, 95, [99, 44, 30, 50], [99, 60, 0, 0]), op(1, 41, 70, [99, 50, 30, 50], [99, 55, 0, 0], { velocitySensitivity: 4 }),
    op(2, 76, 66, [99, 48, 30, 50], [99, 60, 0, 0]), op(5, 19, 60, [99, 56, 36, 50], [99, 45, 0, 0]),
    op(3, 14, 60, [99, 52, 30, 50], [99, 50, 0, 0]), op(9, 0, 50, [99, 60, 40, 50], [99, 40, 0, 0]),
  ]),
  patch('Fallender Effekt', 8, 7, [
    op(1, 0, 96, [90, 30, 26, 45], [99, 90, 0, 0]), op(2, 0, 78, [70, 30, 26, 45], [99, 85, 0, 0]),
    op(1, 0, 90, [90, 30, 26, 45], [99, 88, 0, 0]), op(7, 0, 70, [60, 32, 26, 45], [99, 80, 0, 0]),
    op(3, 0, 64, [60, 32, 26, 45], [99, 80, 0, 0]), off,
  ], { pitchEg: { rates: [99, 34, 30, 60], levels: [78, 50, 22, 50] }, lfo: { speed: 60, delay: 0, pitchDepth: 30, ampDepth: 0, sync: true, wave: 5, pitchSens: 4 } }),
];
