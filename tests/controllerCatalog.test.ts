import { describe, expect, it } from 'vitest';
import { bindingFor, profileFor } from '../src/core/midi/controllerCatalog';
import { applyTarget } from '../src/core/midi/pluginTargets';

describe('MIDI-Controller auf Plugins', () => {
  it('erkennt bekannte Hersteller und fällt auf Standard-MIDI zurück', () => {
    expect(profileFor('Ableton Push 2').id).toBe('PUSH2');
    expect(profileFor('Pioneer DDJ-400').id).toBe('DDJ');
    expect(profileFor('Unbekanntes Keyboard').id).toBe('GENERIC');
  });

  it('Standard-CC 7 geht auf Mixer Kanal 1', () => {
    const profile = profileFor('irgendwas');
    expect(bindingFor(profile, 'cc:7')?.target).toBe('mixer.channel1.volume');
    expect(applyTarget('mixer.channel1.volume', 0.5)).toEqual({ plugin: 'mixer', key: 'channel1.volume', value: 0.5 });
  });
});
