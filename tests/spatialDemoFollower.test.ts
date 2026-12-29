import { describe, expect, it, vi } from 'vitest';
import { SpatialDemoFollower } from '../src/audio/spatial/spatialDemoFollower';
import { startDemo } from '../src/core/spatial/v2/demoMotion';
import { DEFAULT_ROOM_SETUP, planRoomLayout } from '../src/core/spatial/v2/roomSetup';

const sink = () => ({ setSpatialDemoMotion: vi.fn(() => true) });
const room = DEFAULT_ROOM_SETUP;

describe('Demo-Bewegung im 3D-Monitor jedes Nutzers', () => {
  it('sendet die Bahn einmal, mit Startzeit auf der eigenen Audio-Uhr', () => {
    const f = new SpatialDemoFollower(), s = sink(), demo = startDemo('circle', 'channel1', 10_000);
    expect(f.update(s, demo, room, 50, 13_000)).toBe(true);
    expect(s.setSpatialDemoMotion).toHaveBeenCalledExactlyOnceWith('channel1', expect.objectContaining({ kind: 'circle' }), { widthM: room.widthM, depthM: room.depthM }, 47);
    expect(f.update(s, demo, room, 51, 14_000)).toBe(false);
    expect(s.setSpatialDemoMotion).toHaveBeenCalledTimes(1);
  });

  it('beendet die alte Quelle beim Wechsel und beim Ausschalten; nach Neuaufbau wird neu gesendet', () => {
    const f = new SpatialDemoFollower(), s = sink();
    f.update(s, startDemo('circle', 'channel1', 0), room, 0, 0);
    f.update(s, startDemo('square', 'channel2', 0), room, 0, 0);
    expect(s.setSpatialDemoMotion.mock.calls.map((c: unknown[]) => [c[0], c[1] === null])).toEqual([['channel1', false], ['channel1', true], ['channel2', false]]);
    f.reset();
    expect(f.update(s, startDemo('square', 'channel2', 0), room, 0, 0)).toBe(true);
    f.update(s, null, room, 0, 0);
    expect(s.setSpatialDemoMotion.mock.calls.at(-1)).toEqual(['channel2', null, null]);
    // Ohne Demo und bei fremden Quellen geht nichts an den Bus.
    const quiet = sink();
    new SpatialDemoFollower().update(quiet, null, room, 0, 0);
    new SpatialDemoFollower().update(quiet, startDemo('circle', 'preview', 0), room, 0, 0);
    expect(quiet.setSpatialDemoMotion).not.toHaveBeenCalled();
  });

  it('Solo-Lautsprecher steht als feste Position am Lautsprecher', () => {
    const f = new SpatialDemoFollower(), speaker = planRoomLayout(room).speakers[3];
    f.update(sink(), startDemo('solo', 'channel1', 0, { soloSpeakerId: speaker.id }), room, 0, 0);
    expect(f.fixedPosition('channel1', room)).toEqual(speaker.positionM);
    expect(f.fixedPosition('channel2', room)).toBeNull();
    f.update(sink(), startDemo('circle', 'channel1', 0), room, 0, 0);
    expect(f.fixedPosition('channel1', room)).toBeNull();
  });

  it('aufgezeichnete Bahn kommt aus den Einstellungen der Session; neue Aufnahme wird neu gesendet', () => {
    const f = new SpatialDemoFollower(), s = sink(), demo = startDemo('path', 'channel1', 0);
    const path = (x: number) => ({ version: 1, duration: 2, points: [{ time: 0, x: 0, y: 0 }, { time: 2, x, y: 0 }] });
    f.update(s, demo, room, 0, 0, { channel1: path(1) });
    expect(s.setSpatialDemoMotion).toHaveBeenLastCalledWith('channel1', expect.objectContaining({ kind: 'path', path: path(1) }), expect.anything(), 0);
    expect(f.update(s, demo, room, 1, 1000, { channel1: path(1) })).toBe(false);
    expect(f.update(s, demo, room, 1, 1000, { channel1: path(-1) })).toBe(true);
  });
});
