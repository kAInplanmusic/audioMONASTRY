import { describe, expect, it } from 'vitest';
import { DESK_PLUGIN_LEVEL, DESK_SOURCES, deskPluginGain, deskPlugins, sanitizeInput } from '../src/core/mixer/deskInputs';
import { DESK_LINES } from '../src/plugins/sourceChannels';
import { deskContributor, mixerDeskParameters } from '../server/backendMainProcessorControl';
import { createSessionRuntime } from '../server/sessionRuntime';

const channel = (input?: string, fader = 1, more: object = {}) => ({ trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0, pan: 0, fader, mute: false, solo: false, cue: false, xf: 'T', ...(input === undefined ? {} : { input }), ...more });
const desk = (channels: object[], plugins: object = {}, more: object = {}) => ({ channels: Array.from({ length: 8 }, (_, i) => channels[i] ?? channel('')), plugins, xfd: 0.5, ...more });

describe('Pult: Kanäle nur für Titel, Plugins übernimmt der DJ', () => {
  it('ein Kanal trägt einen Titel oder nichts, nie ein Plugin', () => {
    expect(['title', 'title:4', '', 'syntisampler', 'title:9', 3, null].map(sanitizeInput)).toEqual(['title', 'title', '', '', '', '', '']);
  });

  it('übernommen heißt im Main, egal was am Pult eingestellt ist', () => {
    const muted = channel('title', 0, { mute: true });
    const state = desk(Array(8).fill(muted), { syntisampler: { taken: true, level: 0.6 } }, { xfd: 1 });
    const other = desk([channel('title', 1, { solo: true }), channel('title', 1, { xf: 'A' })], { syntisampler: { taken: true, level: 0.6 } }, { xfd: 0 });
    for (const d of [state, other]) expect(mixerDeskParameters(d)!.sources.syntisampler).toEqual({ gain: 0.6, mute: false });
  });

  it('nicht übernommen, herausgenommen oder vom Halter angehalten: still im Main', () => {
    const plugins = deskPlugins({ plugins: { stem: { taken: false }, voice: { taken: true, level: 5 }, song: { taken: 'ja', level: 'x' } } });
    expect(deskPluginGain(plugins, 'instru')).toBe(0);
    expect(deskPluginGain(plugins, 'stem')).toBe(0);
    expect(deskPluginGain(plugins, 'voice')).toBe(1);
    expect(plugins.song).toEqual({ taken: null, level: DESK_PLUGIN_LEVEL });
    expect(mixerDeskParameters(desk([], { voice: { taken: true } }), (id) => id === 'voice')!.sources.voice.gain).toBe(0);
  });

  it('Drops kommen mit dem Ja des DJ; herausgenommen bleiben sie draußen', () => {
    expect(deskPluginGain(deskPlugins({ plugins: {} }), 'drop')).toBe(DESK_PLUGIN_LEVEL);
    expect(deskPluginGain(deskPlugins({ plugins: { drop: { taken: false } } }), 'drop')).toBe(0);
  });

  it('acht Titel haben acht eigene Leitungen mit ihrem Kanalzug; freie Kanäle sind still', () => {
    const p = mixerDeskParameters(desk([channel('title', 0.5), channel('', 1), channel('title', 0.8, { mute: true })]))!;
    expect(p.sources.desk1.gain).toBeCloseTo(0.5, 6);
    expect([p.sources.desk2.gain, p.sources.desk3.gain]).toEqual([0, 0]);
    expect(Object.keys(p.sources).sort()).toEqual([...DESK_LINES, ...DESK_SOURCES].sort());
  });

  it('alte Stände: Plugins auf Kanälen gelten als übernommen, mit dem Fader als Pegel', () => {
    const old = deskPlugins({ channels: [channel('title:1'), channel('syntisampler', 0.4)] });
    expect(old.syntisampler).toEqual({ taken: true, level: 0.4 });
    expect(old.stem.taken).toBeNull();
    expect(deskPlugins({ channels: Array.from({ length: 8 }, () => channel(undefined, 0.3)) }).drumsampler).toEqual({ taken: true, level: 0.3 });
  });

  it('Titelkanäle und Drops liefert nur der Mixer-Halter, Plugins ihr eigener Halter', async () => {
    const r = createSessionRuntime();
    expect(deskContributor(r.session, 'desk1')).toBe('');
    await r.acquirePluginLock('mixer', 'a');
    await r.acquirePluginLock('syntisampler', 'b');
    expect(deskContributor(r.session, 'desk1')).toBe('a');
    expect(deskContributor(r.session, 'syntisampler')).toBeNull();
    expect(deskContributor(r.session, 'drop')).toBeNull();
  });
});
