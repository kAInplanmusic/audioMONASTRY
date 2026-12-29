/** KI-Befehle für die Mastering-Kette von masterMONK und dspMONK: Grenzen, Rechte, Lautsprecher-Schutz. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { voiceControlService } from '../src/core/voice/VoiceControlService';
import '../src/core/voice/pluginCommandRegistry';
import { commandValueHint, ENUM_PARAMS, parseCatalogEntry, validateExecutorOutput } from '../src/core/ai/dawExecutor';
import { filterSpecs, masterEqSettings, suiteSettings } from '../src/core/dsp/masterSuiteSettings';
import { COMMAND_FILTER_FREQS, DSP_PARAM_RANGES, DSP_STAGES, MASTER_PARAM_RANGES, MASTER_STAGES } from '../src/core/dsp/suiteCommands';
import { PLUGIN_COMMAND_CATALOG } from '../src/utils/prompts';

type Raw = Record<string, any>;
const store = vi.hoisted(() => ({ holder: new Set<string>(), saved: {} as Record<string, any>, writes: [] as unknown[][] }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: (id: string) => store.holder.has(id),
  readPluginSettings: (id: string, o?: { section?: string }) => (o?.section ? store.saved[id]?.[o.section] : store.saved[id]) ?? null,
  writePluginSettings: (id: string, value: unknown, o?: { section?: string }) => {
    store.writes.push([id, o?.section]);
    store.saved[id] = o?.section ? { ...store.saved[id], [o.section]: value } : value;
  },
  flushPluginSettings: vi.fn(),
}));

const run = (id: string, command: string) => voiceControlService.executePluginCommand('localUser', id, command);
const suite = (id: string): Raw => store.saved[id]?.suite ?? {};
const OUTPUT = { on: true, preset: 'schutz', low: 120 };

beforeEach(() => {
  store.holder = new Set(['master', 'dsp']); store.writes = [];
  store.saved = { master: { suite: {} }, dsp: { suite: {}, output: OUTPUT } };
});

describe.each([['master', MASTER_STAGES, MASTER_PARAM_RANGES], ['dsp', DSP_STAGES, DSP_PARAM_RANGES]] as const)('%s', (id, stages, ranges) => {
  it('schaltet jede Stufe ein und aus', async () => {
    for (const stage of stages) {
      const read = () => stage === 'filters' ? suite(id).filtersOn : suite(id)[stage]?.on;
      for (const on of [true, false]) {
        expect(await run(id, `stage_${on ? 'on' : 'off'}(${stage})`), stage).toMatchObject({ handled: true });
        expect(read(), stage).toBe(on);
      }
    }
  });

  it('klemmt jeden Regler auf dieselben Grenzen wie die Oberfläche', async () => {
    for (const [param, [min, max]] of Object.entries(ranges)) {
      const [stage, key] = param.split('.');
      for (const [input, want] of [[-99999, min], [99999, max], [(min + max) / 2, (min + max) / 2]]) {
        expect(await run(id, `stage_set(${param}, ${input})`), param).toMatchObject({ handled: true });
        const got = stage === 'mb' && !(key in suite(id).mb) ? suite(id).mb.bands.map((b: Raw) => b[key]) : [suite(id)[stage][key]];
        for (const value of got) expect(value, `${param} ${input}`).toBeCloseTo(want, 6);
      }
    }
    expect(() => suiteSettings(suite(id))).not.toThrow();
  });

  it('verweigert ohne Halterschaft oder Delegation und schreibt dann nichts', async () => {
    store.holder.clear();
    const commands = [`stage_on(comp)`, `stage_off(comp)`, `stage_set(comp.ratio, 2)`, id === 'master' ? 'eq_shift(1-5, 1)' : 'filter_set(1, highpass, 30, 0)'];
    for (const command of commands) expect(await run(id, command), command).toMatchObject({ handled: false, error: 'Plugin zuerst selbst übernehmen.' });
    expect(store.writes).toEqual([]);
  });
});

describe('masterMONK 15-Band-EQ', () => {
  it('verschiebt nur die genannten Bänder und bleibt bei ±12 dB', async () => {
    expect(await run('master', 'eq_shift(1-5, 2)')).toMatchObject({ handled: false, error: expect.stringContaining('stage_on(eq)') });
    await run('master', 'stage_on(eq)');
    for (const command of ['eq_shift(1-5, 12)', 'eq_shift(1-5, 12)', 'eq_shift(15, -99)']) expect(await run('master', command)).toMatchObject({ handled: true });
    expect(masterEqSettings(suite('master').eq).gains).toEqual([12, 12, 12, 12, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, -12]);
  });
  it('lehnt Bänder außerhalb ab: 15 bei masterMONK, 10 bei eqMONK', () => {
    const ok = (pluginId: string, command: string) => validateExecutorOutput(JSON.stringify({ commands: [{ pluginId, command }] })).ok;
    expect([ok('master', 'eq_shift(13-15, 1)'), ok('master', 'eq_shift(14-16, 1)'), ok('eq', 'shift_gain(9-10, 1)'), ok('eq', 'shift_gain(10-12, 1)'), ok('eq', 'shift_gain(0-3, 1)'), ok('eq', 'shift_gain(5-2, 1)'), ok('eq', 'shift_gain(alle, 1)')])
      .toEqual([true, false, true, false, false, false, false]);
  });
});

describe('dspMONK freie Filter', () => {
  it('setzt, ändert und wiederholt einen Filter ohne Doppelungen', async () => {
    for (const command of ['filter_set(1, highpass, 30, 0)', 'filter_set(2, peaking, 300, -99)', 'filter_set(2, peaking, 300, -99)']) {
      expect(await run('dsp', command), command).toMatchObject({ handled: true });
    }
    expect(filterSpecs(suite('dsp').filters, 12)).toMatchObject([{ type: 'highpass', freq: 30 }, { type: 'peaking', freq: 300, gain: -12 }]);
  });
  it('lässt keinen Filter zu, der dem Main die Mitten nimmt, und keine Lücken', async () => {
    for (const command of ['filter_set(1, highpass, 3000, 0)', 'filter_set(1, lowpass, 200, 0)', 'filter_set(5, peaking, 300, 1)', 'filter_set(1, linkwitz, 40, 0)', 'filter_set(1, allpass, 40, 0)']) {
      expect(await run('dsp', command), command).toMatchObject({ handled: false });
    }
    expect(store.writes).toEqual([]);
    expect(Object.keys(COMMAND_FILTER_FREQS)).not.toContain('linkwitz');
  });
});

describe('Lautsprecher-Ausgang (Schutz der Hochtöner)', () => {
  it('kommt in keinem Befehl und keiner Werteliste vor', () => {
    const words = [...Object.values(PLUGIN_COMMAND_CATALOG).flatMap((entry) => parseCatalogEntry(entry).flatMap((c) => [c.name, ...c.params])), ...Object.values(ENUM_PARAMS).flat(), commandValueHint()];
    for (const word of words) expect(word).not.toMatch(/output|speaker|crossover/i);
  });
  it('bleibt bei jedem dspMONK-Befehl unverändert; Versuche werden abgelehnt', async () => {
    for (const stage of DSP_STAGES) await run('dsp', `stage_off(${stage})`);
    for (const param of Object.keys(DSP_PARAM_RANGES)) await run('dsp', `stage_set(${param}, 0)`);
    await run('dsp', 'filter_set(1, notch, 2500, 0)');
    for (const command of ['stage_off(output)', 'stage_set(output.on, 0)', 'stage_set(__proto__.x, 1)', 'output(off)', 'output_off']) {
      expect(await run('dsp', command), command).toMatchObject({ handled: false });
    }
    expect(store.saved.dsp.output).toBe(OUTPUT);
    expect(new Set(store.writes.map(([id, section]) => `${id}.${section}`))).toEqual(new Set(['dsp.suite']));
  });
});
