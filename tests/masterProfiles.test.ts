/**
 * TODO J6: masterMONK-Zielprofile, Vorschlag, pegelgleicher A/B (nur lokaler
 * Monitor) und Bounce mit Profilwerten.
 */
import { describe, expect, it } from 'vitest';
import {
  applyMasterProfile, formatMasterSuggestion, IntegratedLoudness, MASTER_PROFILES, MasterLevelMatch,
  masterProfileKey, masterSuggestionDb,
} from '../src/plugins/masterProfiles';
import { masterBounceSnapshot, resolveMasterSettings } from '../src/plugins/bounceSettings';
import { readPluginSettings, setPluginSettingsHolderCheck, writePluginSettings } from '../src/utils/pluginSettings';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import type { IProcessingContext } from '../src/core/audio/types';

describe('J6 Profilwerte', () => {
  it('Streaming −14 LUFS / −1 dBTP, Club −8 LUFS / −0,3 dBTP, Eigenes frei', () => {
    expect(MASTER_PROFILES.streaming).toMatchObject({ target_loudness: -14, limiter_threshold: -1 });
    expect(MASTER_PROFILES.club).toMatchObject({ target_loudness: -8, limiter_threshold: -0.3 });
    const me = { target_loudness: -11, limiter_threshold: -2, strength: 40 };
    expect(applyMasterProfile(me, 'custom')).toBe(me);
    expect(applyMasterProfile(me, 'streaming')).toEqual({ target_loudness: -14, limiter_threshold: -1, strength: 40 });
    expect(masterProfileKey('club')).toBe('club');
    expect(masterProfileKey(undefined)).toBe('custom');
    expect(masterProfileKey('loud')).toBe('custom');
  });

  it('Session-Stand mit Profil überschreibt Ziel und Ceiling', () => {
    const r = resolveMasterSettings({ targetProfile: 'club', masterMe: { target_loudness: -12, limiter_threshold: -3 } });
    expect(r.profile).toBe('club');
    expect(r.me.target_loudness).toBe(-8);
    expect(r.me.limiter_threshold).toBe(-0.3);
    const c = resolveMasterSettings({ masterMe: { target_loudness: -12, limiter_threshold: -3 } });
    expect(c.profile).toBe('custom');
    expect(c.me.target_loudness).toBe(-12);
  });
});

describe('J6 nur Halter schreibt das Profil', () => {
  it('Nicht-Halter-Schreibversuch bleibt ohne Wirkung', () => {
    setPluginSettingsHolderCheck(() => false);
    writePluginSettings('master', { targetProfile: 'club' });
    expect(readPluginSettings('master')).toBeNull();
    setPluginSettingsHolderCheck((id) => id === 'master');
    writePluginSettings('master', { targetProfile: 'streaming', masterMe: {} });
    expect((readPluginSettings('master') as { targetProfile?: string }).targetProfile).toBe('streaming');
    setPluginSettingsHolderCheck(() => false);
    writePluginSettings('master', { targetProfile: 'club' });
    expect((readPluginSettings('master') as { targetProfile?: string }).targetProfile).toBe('streaming');
  });
});

describe('J6 Vorschlag', () => {
  it('Differenz Ziel − integriert, 0,1 dB gerundet, deutsche Anzeige', () => {
    expect(masterSuggestionDb(-16.1, -14)).toBe(2.1);
    expect(masterSuggestionDb(-6.5, -8)).toBe(-1.5);
    expect(masterSuggestionDb(null, -14)).toBeNull();
    expect(masterSuggestionDb(-80, -14)).toBeNull();
    expect(formatMasterSuggestion(2.1)).toBe('Vorschlag: +2,1 dB');
    expect(formatMasterSuggestion(-1.5)).toBe('Vorschlag: −1,5 dB');
    expect(formatMasterSuggestion(0)).toBe('Vorschlag: ±0,0 dB');
  });

  it('integrierte Lautheit gated relativ (−10 LU) und absolut', () => {
    const il = new IntegratedLoudness();
    expect(il.value).toBeNull();
    for (let i = 0; i < 100; i++) il.add(-14);
    for (let i = 0; i < 100; i++) il.add(-40); // unter −10 LU: verworfen
    il.add(-90); // unter −70: verworfen
    expect(il.value!).toBeCloseTo(-14, 1);
  });
});

describe('J6 A/B-Pegelangleich', () => {
  it('A wird auf B gezogen, B bleibt unverändert, begrenzt ±12 dB', () => {
    const lm = new MasterLevelMatch();
    expect(lm.gainFor('A')).toBe(0);
    lm.record('B', -9, 0);
    lm.record('A', -15, 0);
    expect(lm.gainFor('A')).toBe(6);
    expect(lm.gainFor('B')).toBe(0);
    // Messung mit aktivem Ausgleich wird herausgerechnet.
    lm.record('A', -9, 6);
    expect(lm.measured('A')).toBe(-15);
    lm.record('A', -40, 0);
    expect(lm.gainFor('A')).toBe(12);
  });

  const SR = 48000;
  const BLOCK = 128;
  function run(graph: V2MonitorGraph, blocks: number, onBlock?: (b: number) => void) {
    const main: number[] = [];
    const monitor: number[] = [];
    const dry: number[] = [];
    for (let b = 0; b < blocks; b++) {
      onBlock?.(b);
      const buf = new Float32Array(BLOCK);
      for (let i = 0; i < BLOCK; i++) buf[i] = 0.6 * Math.sin((2 * Math.PI * 220 * (b * BLOCK + i)) / SR);
      graph.setSourceBuffer('channel1', [buf]);
      const ctx: IProcessingContext = { sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: (b * BLOCK) / SR };
      const r = graph.render(ctx);
      main.push(...(r.main?.[0] ?? new Float32Array(BLOCK)));
      monitor.push(...(r.monitor?.[0] ?? new Float32Array(BLOCK)));
      dry.push(...(graph.masterDynamics.outputs[0].buffer?.[0] ?? new Float32Array(BLOCK)));
    }
    return { main, monitor, dry };
  }
  const heavy = (g: V2MonitorGraph) => g.setMasterMastering(-40, 10, 4, 0.5);

  it('A/B wirkt nur auf den lokalen Monitor, nie auf Main', () => {
    const ref = new V2MonitorGraph(SR, BLOCK);
    heavy(ref);
    const plain = run(ref, 80);
    const g = new V2MonitorGraph(SR, BLOCK);
    heavy(g);
    const ab = run(g, 80, (b) => { if (b === 20) g.setMasterCompare(true, 6); });
    expect(ab.main).toEqual(plain.main);
    expect(ab.monitor.slice(40 * BLOCK)).not.toEqual(plain.monitor.slice(40 * BLOCK));
  });

  it('ohne Vergleich bitgleich; A = Signal vor dem Mastering, um den Lookahead verzögert, mit Ausgleich', () => {
    const g = new V2MonitorGraph(SR, BLOCK);
    heavy(g);
    const b = run(g, 30);
    expect(b.monitor).toEqual(b.main);
    const g2 = new V2MonitorGraph(SR, BLOCK);
    heavy(g2);
    g2.setMasterCompare(true, 6);
    const a = run(g2, 40);
    const d = g2.masterMastering.lookaheadSamples;
    const k = Math.pow(10, 6 / 20);
    for (let n = 20 * BLOCK; n < 40 * BLOCK; n += 37) {
      expect(a.monitor[n]).toBeCloseTo(a.dry[n - d] * k, 5);
    }
    g2.setMasterCompare(false, 0);
    const back = run(g2, 5);
    expect(back.monitor).toEqual(back.main);
  });
});

describe('J6 Bounce nutzt das Profil', () => {
  it('Snapshot trägt Ziel und Ceiling des gewählten Profils', () => {
    const snap = masterBounceSnapshot({ targetProfile: 'streaming', masterMe: { target_loudness: -9, limiter_threshold: -0.1 } });
    expect(snap?.parameters).toMatchObject({ target_loudness: -14, limiter_threshold: -1 });
    const club = masterBounceSnapshot({ targetProfile: 'club', masterMe: {} });
    expect(club?.parameters).toMatchObject({ target_loudness: -8, limiter_threshold: -0.3 });
    const own = masterBounceSnapshot({ targetProfile: 'custom', masterMe: { target_loudness: -11, limiter_threshold: -2 } });
    expect(own?.parameters).toMatchObject({ target_loudness: -11, limiter_threshold: -2 });
  });
});
