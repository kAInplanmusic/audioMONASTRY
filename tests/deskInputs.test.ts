import { describe, expect, it } from 'vitest';
import { autoPatchInputs, busOfInput, deskBuses, deskInputs, selectDeskInput, titleBus } from '../src/core/mixer/deskInputs';
import { mixerDeskParameters, deskTitleContributor } from '../server/backendMainProcessorControl';
import { createSessionRuntime } from '../server/sessionRuntime';

const EMPTY = Array<string>(8).fill('');
const off = () => false;
const channel = (input?: string, fader = 1) => ({ trim: 0, hi: 0, mid: 0, low: 0, filter: 0, send: 0, pan: 0, fader, mute: false, solo: false, cue: false, xf: 'T', ...(input === undefined ? {} : { input }) });

describe('freie Eingangswahl des 8-Kanal-Pults', () => {
  it('kein Kanal ist reserviert: jede Quelle geht auf jeden Kanal', () => {
    for (let strip = 0; strip < 8; strip++) for (const id of ['drop', 'drumsampler', 'stem']) {
      expect(selectDeskInput(EMPTY, strip, id, off)[strip]).toBe(id);
    }
  });

  it('eine Quelle zieht um statt doppelt zu klingen', () => {
    const a = selectDeskInput(EMPTY, 0, 'song', off);
    const b = selectDeskInput(a, 5, 'song', off);
    expect(b).toEqual(['', '', '', '', '', 'song', '', '']);
  });

  it('acht Titel passen auf acht Kanäle, jeder mit eigenem Bus', () => {
    let v = EMPTY;
    for (let i = 0; i < 8; i++) v = selectDeskInput(v, i, 'title', off);
    expect(new Set(v.map(busOfInput)).size).toBe(8);
    expect(v.every((x) => titleBus(x) !== null)).toBe(true);
  });

  it('eine gewählte Quelle verdrängt keinen Titel; der Titel bekommt einen anderen Bus', () => {
    let v = EMPTY;
    for (let i = 0; i < 7; i++) v = selectDeskInput(v, i, 'title', off);
    for (const id of ['drop', 'song', 'instru', 'drumsampler', 'voice', 'sound', 'stem', 'syntisampler']) {
      const n = selectDeskInput(v, 7, id, off);
      expect(n[7]).toBe(id);
      expect(n.slice(0, 7).every((x) => titleBus(x) !== null)).toBe(true);
      expect(new Set(n.map(busOfInput)).size).toBe(8);
    }
  });

  it('eingeschaltete Quellen kommen auf den ersten freien Kanal, abgenommene bleiben unten', () => {
    const on = (id: string) => id === 'stem' || id === 'drop';
    expect(autoPatchInputs(EMPTY, on, [])).toEqual(['drop', 'stem', '', '', '', '', '', '']);
    expect(autoPatchInputs(EMPTY, on, ['drop'])).toEqual(['stem', '', '', '', '', '', '', '']);
  });

  it('alte Stände behalten im Mix ihre Reihenfolge; ungültige und doppelte Eingänge sind frei', () => {
    expect(deskInputs({ channels: Array.from({ length: 8 }, () => channel()) })[2]).toBe('drumsampler');
    expect(deskBuses({ channels: [channel('song'), channel('song'), channel('title:2'), channel('quatsch')] })).toEqual([1, null, null, null, null, null, null, null]);
  });

  it('Backend-Main folgt der Belegung; ohne Kanal kein Ton im Hauptmix', () => {
    const channels = Array.from({ length: 8 }, (_, i) => channel(i === 6 ? 'drop' : '', i === 6 ? 0.5 : 1));
    const p = mixerDeskParameters({ channels, xfd: 0.5 })!;
    expect(p.sources.drop.gain).toBeCloseTo(0.5, 6);
    expect(p.sources.song.gain).toBe(0);
  });

  it('einen Titel liefert nur der Mixer-Halter – auch wenn jemand die Quelle hält, deren Bus er geliehen hat', async () => {
    const r = createSessionRuntime();
    await r.acquirePluginLock('mixer', 'a');
    r.session.setPluginSettings('mixer', 'a', { desk: { channels: [channel('title:1'), ...Array.from({ length: 7 }, () => channel(''))] } });
    expect(deskTitleContributor(r.session, 'drop')).toBe('a');
    expect(deskTitleContributor(r.session, 'song')).toBeNull();
    // Alle acht Busse belegt: 'drop' ist an, liegt aber auf keinem Kanal. Vorher spielte dann
    // im Hauptmix der Drop von b im Kanalzug des Titels, der Titel selbst fehlte.
    await r.acquirePluginLock('drop', 'b');
    expect(deskTitleContributor(r.session, 'drop')).toBe('a');
    r.session.setPluginSettings('mixer', 'a', { desk: { channels: Array.from({ length: 8 }, () => channel('')) } });
    expect(deskTitleContributor(r.session, 'drop')).toBeNull();
  });
});
