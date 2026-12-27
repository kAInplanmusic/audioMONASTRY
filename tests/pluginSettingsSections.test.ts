// ▶/■ (Bereich `transport`) und die gemeinsame Uhr (`clock`) liegen im selben Plugin-Stand wie die
// Regler. Terminals speichern ihren Stand ohne Bereich und dürfen diese Bereiche nicht löschen:
// sonst ginge ein mit ■ stummes Plugin bei der nächsten Reglerbewegung auf Main wieder auf.
import { beforeEach, describe, expect, it } from 'vitest';
import { readPluginSettings, setPluginSettingsHolderCheck, writePluginSettings } from '../src/utils/pluginSettings';
import { readPluginTransport, setPluginTransport } from '../src/core/session/pluginTransport';
import { SHARED_CLOCK_SECTION } from '../src/core/audio/live/sharedTransportClock';

beforeEach(() => { setPluginSettingsHolderCheck(() => true); });

describe('Ganzer Plugin-Stand lässt fremde Bereiche stehen', () => {
  it('■ bleibt nach einer Regleränderung aus; ▶ (Zeitstempel) geht nicht verloren', () => {
    writePluginSettings('drop', { quantization: '4bar' });
    setPluginTransport('drop', false);
    writePluginSettings('drop', { quantization: 'now' });
    expect(readPluginTransport('drop').playing).toBe(false);
    setPluginTransport('drop', true);
    const at = readPluginTransport('drop').at;
    expect(at).toBeGreaterThan(0);
    writePluginSettings('drop', { quantization: '1bar' });
    expect(readPluginTransport('drop')).toEqual({ playing: true, at });
    expect(readPluginSettings('drop')).toMatchObject({ quantization: '1bar' });
  });

  it('der Pultstand löscht die gemeinsame Uhr nicht', () => {
    writePluginSettings('mixer', { running: true, bpm: 128 }, { section: SHARED_CLOCK_SECTION });
    writePluginSettings('mixer', { desk: { master: 0.7 } });
    expect(readPluginSettings('mixer', { section: SHARED_CLOCK_SECTION })).toEqual({ running: true, bpm: 128 });
  });
});
