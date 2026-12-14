import { describe, expect, it } from 'vitest';
import { EQ_BANDS, EQ_DEFAULT_SLOPE } from '../shared/eqBands';
import { eqAbChannels, eqAbSlopes, eqAbTypes, eqSessionSettings, swapEqAbSlots, type EqAbStore } from '../src/components/eqCompare';

const store = (gain: number, type: EqAbStore['types'][number], slope: number): EqAbStore => ({
  gains: EQ_BANDS.map(() => gain), qs: EQ_BANDS.map(() => 1.2),
  types: EQ_BANDS.map((b, i) => (i === 0 ? type : b.type)), slopes: EQ_BANDS.map((_, i) => (i === 0 ? slope : EQ_DEFAULT_SLOPE)),
  channels: EQ_BANDS.map(() => 'stereo'),
});
const parse = (o: { gains: number[]; qs: number[]; types?: unknown; slopes?: unknown; channels?: unknown }): EqAbStore =>
  ({ gains: o.gains, qs: o.qs, types: eqAbTypes(o.types), slopes: eqAbSlopes(o.slopes), channels: eqAbChannels(o.channels) });

describe('eqMONK A/B-Slots (TODO 2.4 C2 Rest)', () => {
  it('A→B→A behält Filtertyp und Steilheit je Band über die Session-Settings', () => {
    const a = store(3, 'highpass', 48);
    const first = swapEqAbSlots(a, null);
    expect(first.load).toEqual(a);
    const b = store(-6, 'notch', 12);
    // B wird bearbeitet, A liegt geparkt in der Session.
    const saved = JSON.parse(JSON.stringify(eqSessionSettings({
      gains: b.gains, qs: b.qs, power: true, preampDb: 0, ab: { slot: 'B', other: first.park }, types: b.types, slopes: b.slopes,
    })));
    const back = swapEqAbSlots(b, parse(saved.ab.other));
    expect(back.load).toEqual(a);
    expect(back.load.types[0]).toBe('highpass');
    expect(back.load.slopes[0]).toBe(48);
    expect(back.park).toEqual(b);
  });

  it('alte Slots ohne Typ/Steilheit bekommen SSOT-Standard, ungültige Werte werden ersetzt', () => {
    expect(eqAbTypes(undefined)).toEqual(EQ_BANDS.map((b) => b.type));
    expect(eqAbSlopes(undefined)).toEqual(EQ_BANDS.map(() => EQ_DEFAULT_SLOPE));
    expect(eqAbTypes(EQ_BANDS.map(() => 'bogus'))[0]).toBe(EQ_BANDS[0].type);
  });
});
