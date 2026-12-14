/**
 * TODO 2.4 C6: Sicherheitsstart beim Laden fremder Presets/Messungen.
 * Schwellen (Spitze > +6 dB, Pegelanstieg > 3 dB, inkl. Vorpegel), Halter-only-
 * Bestätigung über die serverseitigen Session-Settings, gleiche Absenkung auf
 * Backend-Main und Monitor, eigene Presets ohne Sicherheitsstart.
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS, eqEffectivePreampDb, sanitizeEqSafeStartDb } from '../shared/eqBands';
import { EQ_SAFE_START_PEAK_DB, eqSafeStartDb } from '../shared/eqMath';
import { eqForeignLoad, eqTerminalBands } from '../src/components/eqTerminalCurve';
import { eqSessionSettings } from '../src/components/eqCompare';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { AudioPort } from '../src/core/audio/AudioGraph';

const flat = () => Array(12).fill(0) as number[];
const qs = EQ_BANDS.map((b) => b.q);
const one = (i: number, db: number) => { const g = flat(); g[i] = db; return g; };

describe('Sicherheitsstart: Schwellen', () => {
  it('flache und moderate Kurven laden normal', () => {
    expect(eqForeignLoad({ gains: flat() })?.safeStartDb).toBe(0);
    expect(eqForeignLoad({ gains: one(6, 5) })?.safeStartDb).toBe(0);
  });

  it('Spitze über +6 dB senkt um den Überschuss ab (aufgerundet auf 0,1 dB)', () => {
    const r = eqSafeStartDb(eqTerminalBands(one(6, 12), qs), 0, 48000);
    expect(r.peakDb).toBeGreaterThan(11.9);
    expect(r.safeStartDb).toBeLessThanOrEqual(-(r.peakDb - EQ_SAFE_START_PEAK_DB) + 1e-9);
    expect(r.safeStartDb).toBeGreaterThan(-(r.peakDb - EQ_SAFE_START_PEAK_DB) - 0.11);
  });

  it('breiter Anstieg > 3 dB ohne hohe Spitze löst ebenfalls aus', () => {
    const r = eqSafeStartDb(eqTerminalBands(Array(12).fill(4.5), qs), -0, 48000);
    expect(r.riseDb).toBeGreaterThan(3);
    expect(r.safeStartDb).toBeLessThan(0);
  });

  it('Vorpegel zählt mit: kompensierte Kurve braucht keinen Sicherheitsstart', () => {
    expect(eqForeignLoad({ gains: one(6, 12), preampDb: -12 })?.safeStartDb).toBe(0);
    expect(eqForeignLoad({ gains: one(6, 12) })!.safeStartDb).toBeLessThan(0);
  });

  it('ungültige Dateien werden abgelehnt; Grenzen geklemmt', () => {
    expect(eqForeignLoad(null)).toBeNull();
    expect(eqForeignLoad({ gains: [1, 2] })).toBeNull();
    expect(sanitizeEqSafeStartDb(5)).toBe(0);
    expect(sanitizeEqSafeStartDb(-99)).toBe(-24);
    expect(eqEffectivePreampDb(-20, -20)).toBe(-24);
  });

  it('eigene Session-Settings ohne Sicherheitsstart tragen kein Feld', () => {
    const own = eqSessionSettings({ gains: one(6, 12), qs, power: true, preampDb: 0, ab: { slot: 'A', other: null } });
    expect('safeStartDb' in own).toBe(false);
    expect(eqEffectivePreampDb(own.preampDb, (own as { safeStartDb?: number }).safeStartDb)).toBe(0);
  });
});

const SR = 48000;
const PACKET = SR / 100;
const tone = (hz: number) => {
  const x = new Float32Array(PACKET * 2);
  for (let f = 0; f < PACKET; f++) { const v = 0.02 * Math.sin(2 * Math.PI * hz * f / SR); x[2 * f] = v; x[2 * f + 1] = v; }
  return x;
};
const rms = (x: ArrayLike<number>, from: number, to: number) => { let s = 0; for (let i = from; i < to; i++) s += x[i] * x[i]; return Math.sqrt(s / (to - from)); };

describe('Sicherheitsstart: Session-State, Halter bestätigt, Backend/Monitor gleich', () => {
  const setup = async () => {
    const runtime = createSessionRuntime();
    await runtime.acquirePluginLock('eq', 'a');
    runtime.session.applyEvent({ id: crypto.randomUUID(), type: 'plugin-state', senderUserId: 'a', pluginId: 'eq', state: 'PRO' });
    const write = (user: string, s: unknown) => runtime.session.setPluginSettings('eq', user, s, Date.now(), () => false);
    const render = () => {
      const p = new BackendMainProcessors(SR);
      const out: number[] = [];
      for (let k = 0; k < 40; k++) out.push(...p.process(new Map([['song', tone(1000)]]), mainProcessorSnapshot(runtime.session, runtime.delegations)));
      return 20 * Math.log10(rms(out, out.length / 2, out.length));
    };
    return { runtime, write, render };
  };
  const base = { gains: one(6, 1), qs, power: true, preampDb: 0 };

  it('Absenkung wirkt im Backend-Main; nur der Halter hebt sie auf', async () => {
    const { runtime, write, render } = await setup();
    expect(write('a', base).ok).toBe(true);
    const normal = render();
    expect(write('a', { ...base, safeStartDb: -6 }).ok).toBe(true);
    expect(render() - normal).toBeCloseTo(-6, 1);
    // Nicht-Halter darf nicht bestätigen.
    expect(write('b', base).ok).toBe(false);
    expect(runtime.session.getPluginSettings('eq')?.settings.safeStartDb).toBe(-6);
    expect(render() - normal).toBeCloseTo(-6, 1);
    // Halter bestätigt: zurück auf volle Lautstärke.
    expect(write('a', base).ok).toBe(true);
    expect(render()).toBeCloseTo(normal, 6);
  });

  it('Monitor senkt mit demselben wirksamen Vorpegel gleich weit ab', () => {
    const level = (pre: number) => {
      const graph = new V2MonitorGraph(SR, 128);
      graph.setMasterEqBands(one(6, 1), pre);
      const node = graph.masterEq;
      const port = new AudioPort(node, 'output', 'safe-in');
      node.inputs[0].connections[0] = port;
      const y: number[] = [];
      for (let s = 0; s < SR / 2; s += 128) {
        const x = Float32Array.from({ length: 128 }, (_, i) => 0.02 * Math.sin(2 * Math.PI * 1000 * (s + i) / SR));
        port.buffer = [x, x.slice()];
        node.process({ sampleRate: SR, bufferSize: 128, currentTime: s / SR, quantum: 128 });
        y.push(...(node.outputs[0].buffer as Float32Array[])[0]);
      }
      return 20 * Math.log10(rms(y, y.length / 2, y.length));
    };
    expect(level(eqEffectivePreampDb(0, -6)) - level(eqEffectivePreampDb(0, 0))).toBeCloseTo(-6, 2);
  });
});
