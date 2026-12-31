// @vitest-environment jsdom
/** Bausteine und reine Ansichten der Großansicht: Klaviatur, effectMONK, stemMONK, dropMONK, Raum von spatialMONK. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ write: vi.fn(), saved: {} as Record<string, unknown>, lock: { active: true, lockedBy: 'me' } }));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me', onConnectionState: (cb: (s: string) => void) => { cb('online'); return () => {}; } } }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: mocks.lock }) }));
vi.mock('../src/hooks/useLivePluginSettings', () => ({ useLivePluginSettings: () => {} }));
vi.mock('../src/utils/pluginSettings', () => ({
  readPluginSettings: () => mocks.saved, writePluginSettings: mocks.write, flushPluginSettings: vi.fn(),
}));

import { BvKeys } from '../src/components/BigViewParts';
import { DropBigView } from '../src/components/DropBigView';
import { SpatialBigRoom } from '../src/components/SpatialBigView';
import { StemBigView } from '../src/components/StemBigView';
import { EffectRack } from '../src/components/am/EffectRack';
import { closeBigView, openBigView, setOwnBigViews } from '../src/hooks/useBigView';

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
afterEach(() => { cleanup(); closeBigView(); vi.clearAllMocks(); mocks.lock.lockedBy = 'me'; });

describe('Klaviatur', () => {
  it('hält zwei Finger getrennt und endet auch, wenn die Ansicht zugeht', () => {
    const down = vi.fn(), up = vi.fn();
    const view = render(<BvKeys base={48} disabled={false} onDown={down} onUp={up} />);
    fireEvent.pointerDown(button('Note C3'), { pointerId: 1 });
    fireEvent.pointerDown(button('Note F#3'), { pointerId: 2 });
    expect(down.mock.calls.map(([n]) => n)).toEqual([48, 54]);
    fireEvent.pointerUp(button('Note C3'), { pointerId: 1 });
    fireEvent.lostPointerCapture(button('Note C3'), { pointerId: 1 });
    expect(up.mock.calls).toEqual([[48]]);
    view.unmount();
    expect(up.mock.calls).toEqual([[48], [54]]);
  });
  it('spielt mit der Tastatur, solange die Taste gehalten wird', () => {
    const down = vi.fn(), up = vi.fn();
    render(<BvKeys base={60} pads disabled={false} onDown={down} onUp={up} />);
    expect(screen.getAllByRole('button')).toHaveLength(16);
    fireEvent.keyDown(button('Note D4'), { key: 'Enter' });
    fireEvent.keyDown(button('Note D4'), { key: 'Enter', repeat: true });
    expect(down).toHaveBeenCalledTimes(1);
    fireEvent.keyUp(button('Note D4'), { key: 'Enter' });
    expect(up).toHaveBeenCalledExactlyOnceWith(62);
  });
});

describe('effectMONK groß', () => {
  const open = () => { setOwnBigViews(['effect']); openBigView('effect'); mocks.saved = { wet: 0.5, feedback: 0.4, rate: 1, depth: 0.5, fremd: 7 }; render(<EffectRack />); return within(screen.getByRole('dialog', { name: 'effectMONK groß' })); };
  it('XY-Feld und Charakter schreiben denselben Stand wie das Studio', () => {
    const big = open();
    fireEvent.keyDown(big.getByRole('slider', { name: 'Effekt spielen' }), { key: 'ArrowUp' });
    const [id, value, where] = mocks.write.mock.calls[0];
    expect([id, where]).toEqual(['effect', { section: 'backendMain' }]);
    expect(value.wet).toBeGreaterThan(0.5);
    expect(value).toMatchObject({ rate: 1, depth: 0.5, fremd: 7 });
    expect(value.feedback).toBeCloseTo(0.4, 5);
    fireEvent.click(big.getByRole('button', { name: 'Wash' }));
    expect(mocks.write.mock.calls[1][1]).toMatchObject({ wet: 0.55, feedback: 0.8, rate: 0.08, depth: 0.45 });
    expect(big.getByRole('button', { name: 'Wash' }).getAttribute('aria-pressed')).toBe('true');
  });
  it('ist bei fremdem Halter gesperrt', () => {
    mocks.lock.lockedBy = 'anderer';
    const big = open();
    expect((big.getByRole('button', { name: 'Wash' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(big.getByRole('slider', { name: 'Effekt spielen' }), { key: 'ArrowUp' });
    expect(mocks.write).not.toHaveBeenCalled();
  });
});

describe('stemMONK groß', () => {
  it('spielt nur fertige Stems, und zwar beim Berühren', () => {
    const play = vi.fn(), split = vi.fn();
    render(<StemBigView status="" busy={false} hasFile onPick={vi.fn()} canSplit onSplit={split} canPlayAll onPlayAll={vi.fn()} warp onWarp={vi.fn()} disabled={false}
      stems={[{ key: 'vocals', label: 'Vocals', color: '#f0f', ready: true, play }, { key: 'melody', label: 'Melodie', color: '#0ff', ready: false, play }]} />);
    fireEvent.pointerDown(button('Vocals anspielen'));
    fireEvent.click(button('Vocals anspielen'), { detail: 1 });
    expect(play).toHaveBeenCalledTimes(1);
    expect(button('Melodie anspielen').disabled).toBe(true);
    fireEvent.click(button('Trennen'));
    expect(split).toHaveBeenCalledTimes(1);
  });
});

describe('dropMONK groß', () => {
  const props = {
    status: '', onMode: vi.fn(), cats: [['all', 'Alle']] as const, cat: 'all', onCat: vi.fn(), pads: [], quant: '1bar' as const, onQuant: vi.fn(), loop: false, onLoop: vi.fn(),
    length: 1, onLength: vi.fn(), fade: { from: '0', to: '', bars: 8 }, fadeBars: [4, 8], onFade: vi.fn(), onHear: vi.fn(), onHush: vi.fn(), canHear: false, canSend: false, sending: false, onSend: vi.fn(), disabled: false,
  };
  it('wählt für den Übergang Von und Nach mit je einer Taste', () => {
    render(<DropBigView {...props} mode="dj_transition" titles={[{ channel: 0, name: 'Eins' }, { channel: 3, name: 'Zwei' }]} />);
    expect(button('Von 1 Eins').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button('Nach 4 Zwei'));
    fireEvent.click(button('4 Takte'));
    expect(props.onFade.mock.calls).toEqual([[{ to: '3' }], [{ bars: 4 }]]);
  });
  it('sagt, wenn dafür ein Titel fehlt', () => {
    render(<DropBigView {...props} mode="dj_transition" titles={[{ channel: 0, name: 'Eins' }]} />);
    expect(screen.getByText('Dafür müssen zwei Titel auf dem Pult liegen')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Von/ })).toBeNull();
  });
});

describe('spatialMONK: Raum', () => {
  const sources = [{ id: 'channel1', name: 'Drops', x: 0, y: 0 }, { id: 'channel2', name: 'Song', x: 0.5, y: 0.5 }];
  it('Anfassen wählt die Quelle, Ziehen bewegt nur sie und bleibt im Raum', () => {
    const active = vi.fn(), move = vi.fn();
    render(<SpatialBigRoom sources={sources} active="channel1" fixed={false} disabled={false} onActive={active} onMove={move} />);
    screen.getByRole('group', { name: 'Raum' }).getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 }) as DOMRect;
    const song = button('Song im Raum');
    fireEvent.pointerMove(song, { pointerId: 1, clientX: 10, clientY: 10 });
    expect(move).not.toHaveBeenCalled();
    fireEvent.pointerDown(song, { pointerId: 1 });
    fireEvent.pointerMove(song, { pointerId: 1, clientX: 50, clientY: 25 });
    fireEvent.pointerMove(song, { pointerId: 1, clientX: 900, clientY: -50 });
    fireEvent.pointerUp(song, { pointerId: 1 });
    fireEvent.pointerMove(song, { pointerId: 1, clientX: 50, clientY: 25 });
    expect(active).toHaveBeenCalledExactlyOnceWith('channel2');
    expect(move.mock.calls).toEqual([['channel2', -0.5, 0.5], ['channel2', 1, 1]]);
  });
  it('hält während Aufnahme und Effekt die anderen Quellen fest', () => {
    render(<SpatialBigRoom sources={sources} active="channel1" fixed disabled={false} onActive={vi.fn()} onMove={vi.fn()} />);
    expect([button('Drops im Raum').disabled, button('Song im Raum').disabled]).toEqual([false, true]);
  });
});
