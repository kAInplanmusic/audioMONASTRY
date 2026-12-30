// Jeder Regler, den die Oberflächen von mixer, effect, spatial, eq, dsp und master in den Session-Stand
// schreiben, muss den fertigen Main hörbar ändern: Session (Halter) → `mainProcessorSnapshot` → Backend-Main.
// Eine Zeile = ein Regler; wird er nicht mehr ausgewertet, ist die Ausgabe bitgleich und der Test rot.
import { describe, expect, it } from 'vitest';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { EQ_BANDS } from '../shared/eqBands';

type Obj = Record<string, unknown>;
const SR = 48000, N = 480, BLOCKS = 24;
/** Breitbandig, pegelwechselnd und stereo: genug für Dynamik, Filter und Breite. */
const input = (seed: number): Float32Array[] => Array.from({ length: BLOCKS }, (_, b) => {
  const x = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) {
    const t = (b * N + i) / SR, a = b % 8 < 4 ? 0.7 : 0.1;
    const v = Math.sin(2 * Math.PI * 60 * t) + 0.6 * Math.sin(2 * Math.PI * 1000 * seed * t) + 0.4 * Math.sin(2 * Math.PI * 9000 * t);
    x[2 * i] = a * v * 0.6;
    x[2 * i + 1] = a * (v * 0.4 + 0.3 * Math.sin(2 * Math.PI * 90 * t + 1));
  }
  return x;
});
const BLOCKS_IN = { desk1: input(1), desk2: input(1.7), song: input(2.3) };

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const merge = (a: Obj, b: Obj): Obj => {
  const out: Obj = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k] as Obj, v) : v;
  return out;
};

async function render(settings: Record<string, Obj>): Promise<Float32Array> {
  const runtime = createSessionRuntime();
  for (const id of Object.keys(settings)) {
    await runtime.acquirePluginLock(id, 'a');
    if (id !== 'mixer') runtime.session.applyEvent({ id: crypto.randomUUID(), type: 'plugin-state', senderUserId: 'a', pluginId: id, state: 'PRO' });
    expect(runtime.session.setPluginSettings(id, 'a', settings[id]).ok, id).toBe(true);
  }
  const main = new BackendMainProcessors(SR), out = new Float32Array(BLOCKS * N * 2);
  const snapshot = mainProcessorSnapshot(runtime.session, runtime.delegations);
  for (const id of Object.keys(settings)) expect(snapshot[id as 'eq']?.active, `${id} aktiv`).toBe(true);
  for (let b = 0; b < BLOCKS; b++) out.set(main.process(new Map(Object.entries(BLOCKS_IN).map(([id, x]) => [id, x[b]])), snapshot), b * N * 2);
  return out;
}

const EFFECT: Obj = { backendMain: { wet: 0.5, feedback: 0.4, rate: 2, depth: 0.5 } };
const channel = (p: Obj = {}): Obj => ({ trim: 0, filter: 0, pan: 0, fader: 0.8, mute: false, solo: false, xf: 'T', send: 0.8, low: 0, mid: 0, hi: 0, input: 'title', ...p });
const channels = (p: Obj = {}) => Array.from({ length: 8 }, (_, i) => channel(i === 0 ? p : {}));
const desk = (p: Obj, ch: Obj = {}): Obj => ({ desk: { channels: channels(ch), plugins: { song: { taken: true, level: 0.7 } }, xfd: 0.5, curve: 'smooth', master: 0.8, macros: { flt: 0, fx: 1, build: 0 }, ...p } });
const bands = (p: Obj) => ({ mb: { bands: [{ threshold: -30, ratio: 4, ...p }, {}, {}] } });
const ten = (v: unknown, rest: unknown) => EQ_BANDS.map((_b, i) => (i === 4 ? v : rest));
const DESK = { mixer: { ...desk({}), backendMain: { sources: { desk1: { sendSpatial: 1 } } } } };

/** Kette mit laufenden Stufen; jede Zeile verstellt genau einen Wert davon. */
const SUITE: Obj = {
  sat: { on: true, drive: 6, mix: 0.8, exciter: 0.3 }, comp: { on: true, threshold: -20, ratio: 3, mix: 0.9 },
  mb: { on: true, bands: [{ threshold: -30, ratio: 4 }, { threshold: -30, ratio: 4 }, { threshold: -30, ratio: 4 }] },
  stereo: { on: true, width: 1.2, depth: 0.3 },
};
const SUITE_ROWS: [string, Obj][] = [
  ...['sat', 'comp', 'mb', 'stereo'].map((k): [string, Obj] => [`${k} aus`, { [k]: { on: false } }]),
  ...Object.entries({ drive: 12, mix: 0.3, exciter: 0.9, exciterHz: 3000, tube: true }).map(([k, v]): [string, Obj] => [`sat.${k}`, { sat: { [k]: v } }]),
  ...Object.entries({ threshold: -35, ratio: 8, attack: 2, release: 600, knee: 15, makeup: 5, mix: 0.3 }).map(([k, v]): [string, Obj] => [`comp.${k}`, { comp: { [k]: v } }]),
  ...Object.entries({ low: 300, high: 6000 }).map(([k, v]): [string, Obj] => [`mb.${k}`, { mb: { [k]: v } }]),
  ...Object.entries({ threshold: -45, ratio: 9, attack: 2, release: 900, gain: 5 }).map(([k, v]): [string, Obj] => [`mb.bands.${k}`, bands({ [k]: v })]),
  ...Object.entries({ width: 0.2, monoHz: 250, depth: 0.9 }).map(([k, v]): [string, Obj] => [`stereo.${k}`, { stereo: { [k]: v } }]),
  ['limiter.gain', { limiter: { gain: 6 } }],
];
const suite = (rows: [string, Obj][]) => rows.map(([name, v]): [string, Obj] => [`suite ${name}`, { suite: v }]);

const TABLE: [plugin: string, base: Record<string, Obj>, rows: [string, Obj][]][] = [
  ['mixer', { ...DESK, effect: EFFECT, spatial: { backendMain: { pan: 0.5, width: 0.5 } } }, [
    ...Object.entries({ fader: 0.4, trim: 6, hi: -20, mid: -20, low: -20, send: 0, filter: 0.7, pan: 0.6, xf: 'A', mute: true, solo: true })
      .map(([k, v]): [string, Obj] => [`Kanal ${k}`, desk({}, { [k]: v })]),
    ['Makro 1', desk({ macros: { flt: -0.8, fx: 1, build: 0 } })], ['Makro 2', desk({ macros: { flt: 0, fx: 0.2, build: 0 } })],
    ['Makro 3', desk({ macros: { flt: 0, fx: 1, build: 1 } })],
    ...Object.entries({ sendEffect: 0.2, sendSpatial: 0, mute: true }).map(([k, v]): [string, Obj] => [`Main-Kanalzug ${k}`, { backendMain: { sources: { desk1: { [k]: v } } } }]),
    ['Master-Fader', desk({ master: 0.4 })],
    ['Plugin-Pegel', desk({ plugins: { song: { taken: true, level: 0.2 } } })], ['Plugin herausgenommen', desk({ plugins: { song: { taken: false, level: 0.7 } } })],
    ['Crossfader', desk({ xfd: 0.9 }, { xf: 'A' })],
  ]],
  ['effect', { ...DESK, effect: EFFECT },
    Object.entries({ wet: 0.1, feedback: 0.8, rate: 8, depth: 0.05 }).map(([k, v]): [string, Obj] => [k, { backendMain: { [k]: v } }])],
  ['spatial', { ...DESK, spatial: { backendMain: { pan: 0, width: 1 } } },
    [['pan', { backendMain: { pan: 0.7 } }], ['width', { backendMain: { width: 0.2 } }]]],
  ['eq', { eq: { gains: ten(6, 0), qs: EQ_BANDS.map((b) => b.q), preampDb: 0, power: true } }, [
    ...EQ_BANDS.map((_b, i): [string, Obj] => [`Band ${i + 1}`, { gains: EQ_BANDS.map((_x, k) => (k === i ? -9 : k === 4 ? 6 : 0)) }]),
    ['Q', { qs: ten(6, 1) }], ['Vorpegel', { preampDb: -6 }], ['Sicherheitsstart', { safeStartDb: -6 }], ['Power', { power: false }],
    ['Typ', { types: EQ_BANDS.map((b, i) => (i === 4 ? 'highshelf' : b.type)) }],
    ['Steilheit', { types: EQ_BANDS.map((b, i) => (i === 0 ? 'highpass' : b.type)), slopes: EQ_BANDS.map(() => 48) }],
    ['Kanalmodus', { channels: ten('side', 'stereo') }], ['Entwurf', { design: 'rbj', gains: EQ_BANDS.map((_b, i) => (i === 8 ? 9 : 0)) }],
  ]],
  ['dsp', { dsp: { backendMain: { cutoff: 800, resonance: 0.5, depth: 0.5, drive: 0.4, compOn: true, compThreshold: -6, compRatio: 3, limOn: true, limThreshold: -15, limCeiling: -12, limRatio: 2 } } }, [
    ...Object.entries({ cutoff: 4000, resonance: 0.95, depth: 0, drive: 0.9, compOn: false, compThreshold: -30, compRatio: 9, compMakeup: 6, limOn: false, limThreshold: -40, limRatio: 15, limCeiling: 0, targets: ['song'] })
      .map(([k, v]): [string, Obj] => [k, { backendMain: { [k]: v } }]),
  ]],
  ['dsp', { dsp: { suite: { ...SUITE, limiter: { on: true, ceiling: -12, gain: 3 }, filters: [{ type: 'peaking', freq: 1000, gain: 6, q: 1 }] } } }, [
    ...suite(SUITE_ROWS),
    ...suite([['limiter aus', { limiter: { on: false } }], ['limiter.ceiling', { limiter: { ceiling: -3 } }], ['limiter.release', { limiter: { release: 900 } }],
      ['Filter aus', { filtersOn: false }], ['Filter', { filters: [{ type: 'peaking', freq: 5000, gain: 6, q: 1 }] }]]),
  ]],
  ['master', { master: { backendMain: { gain: 0.9 }, masterMe: {}, suite: SUITE } }, [
    ['Summenpegel', { backendMain: { gain: 0.4 } }], ['Limiter aus', { backendMain: { limiter: { active: false } } }],
    ...Object.entries({ input_gain: -6, highpass_freq: 110, tilt_gain: 5, attack: 0.6, release: 290 }).map(([k, v]): [string, Obj] => [k, { masterMe: { [k]: v } }]),
    ...suite(SUITE_ROWS),
    ['15-Band-EQ', { suite: { eq: { on: true, gains: Array.from({ length: 15 }, (_x, i) => (i === 7 ? 6 : 0)) } } }],
  ]],
];

describe.each(TABLE)('%s: jeder Regler ändert den Main', (plugin, base, rows) => {
  const reference = render(base);
  it.each(rows)('%s', async (_name, change) => {
    const a = await reference, b = await render({ ...base, [plugin]: merge(base[plugin], change) });
    let diff = 0;
    for (let i = 0; i < a.length; i++) { if (!Number.isFinite(b[i])) throw new Error('nicht endlich'); diff = Math.max(diff, Math.abs(a[i] - b[i])); }
    // −80 dBFS: klar über Rundung, klar unter jeder gewollten Änderung.
    expect(diff).toBeGreaterThan(1e-4);
  });
});
