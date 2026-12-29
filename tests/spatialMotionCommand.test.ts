import { describe, expect, it } from 'vitest';
import { demoPositionAt, fillDemoMotionBlock, normalizeDemoMotion, startDemo } from '../src/core/spatial/v2/demoMotion';
import { motionCommandFromText, motionCommandPath } from '../src/core/spatial/v2/motionCommand';

const ROOM = { widthM: 10, depthM: 6 };
const command = (text: string) => { const c = motionCommandFromText(text); if (!c.ok) throw new Error(c.reason); return c; };
const at = (text: string, seconds: number) => {
  const c = command(text);
  return demoPositionAt(startDemo(c.kind, 'channel1', 0, { ...c.options, radius: 0.8 }), ROOM, seconds)!;
};

describe('spatialMONK: Text → geprüfte Bahn (SP-P3-02)', () => {
  it('ein Weg einer Linie dauert so lange wie beschrieben und bleibt am Ziel stehen', () => {
    expect(at('von links nach rechts in 5 Sekunden', 0).x).toBeCloseTo(-4);
    expect(at('von links nach rechts in 5 Sekunden', 5).x).toBeCloseTo(4);
    expect(at('von links nach rechts in 5 Sekunden', 60).x).toBeCloseTo(4);
    expect(at('von hinten nach vorne in 3 s', 0).y).toBeCloseTo(-2.4);
    expect(at('von hinten nach vorne in 3 s', 9).y).toBeCloseTo(2.4);
  });

  it('endlos läuft zurück statt zu springen; linksherum dreht gegen rechtsherum', () => {
    expect(at('von links nach rechts in 5 Sekunden endlos', 10).x).toBeCloseTo(-4);
    expect(at('Kreis 8 Sekunden endlos', 2).x).toBeCloseTo(4);
    expect(at('Kreis linksherum 8 Sekunden endlos', 2).x).toBeCloseTo(-4);
  });

  it('Audio-Block und Anzeige nutzen dieselbe Bahn, auch beim Anhalten', () => {
    const c = command('von rechts nach links in 2 s');
    const state = startDemo(c.kind, 'channel1', 0, c.options);
    const x = new Float32Array(128), y = new Float32Array(128);
    for (const start of [0.5, 1.999, 2.5]) {
      expect(fillDemoMotionBlock(state, ROOM, start, 48000, x, y)).toBe(true);
      for (const i of [0, 127]) expect(x[i]).toBeCloseTo(demoPositionAt(state, ROOM, start + i / 48000)!.x, 5);
    }
  });

  it('Unklares und zu kurze oder zu lange Bewegungen werden abgelehnt statt geraten', () => {
    for (const text of ['', 'nach Jupiter', 'zur Mitte', 'Kreis in 1 Sekunde', 'Kreis in 200 Sekunden', 'links nach rechts in 100 Sekunden'])
      expect(motionCommandFromText(text).ok, text).toBe(false);
  });

  it('Vorschau zeigt genau den Weg und bleibt im Raum; der Befehl übersteht die Session', () => {
    const line = motionCommandPath(command('von links nach rechts in 4 s'), ROOM);
    expect(line[0].x).toBeCloseTo(-4); expect(line.at(-1)!.x).toBeCloseTo(4);
    for (const p of motionCommandPath(command('Acht in 10 s endlos'), ROOM)) {
      expect(Math.abs(p.x)).toBeLessThanOrEqual(5); expect(Math.abs(p.y)).toBeLessThanOrEqual(3);
    }
    const c = command('Kreis linksherum 6 s');
    const state = startDemo(c.kind, 'channel1', 123, c.options);
    expect(normalizeDemoMotion(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(state).toMatchObject({ mirror: true, endPhase: 1, periodSec: 6 });
    // Fremde Werte und nicht bewegte Arten tragen die Zusätze nie.
    expect(normalizeDemoMotion({ ...state, mirror: 'ja', endPhase: 0.3 })).not.toHaveProperty('mirror');
    expect(normalizeDemoMotion({ ...state, kind: 'front' })).not.toHaveProperty('endPhase');
  });
});
