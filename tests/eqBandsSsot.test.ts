/**
 * Betreiber 2026-12-02: EQ appweit 12 Bänder, eine Quelle (shared/eqBands.ts).
 * ============================================================================
 * Vorher: eqMONK-Oberfläche und Worklet 36 Bänder, Engine/Adapter eine eigene
 * 12er-Liste (30…16000 Hz), Backend/PA eine dritte (40…20000 Hz). Die Engine
 * nahm von den 36 UI-Bändern nur die ersten 12 (20–200 Hz).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EQ_BAND_COUNT,
  EQ_BANDS,
  legacyThirdOctaveFreq,
  toEqBandValues,
} from '../shared/eqBands';
import { MASTER_EQ_BANDS } from '../server/backendMainProcessors';

const read = (path: string) => readFileSync(path, 'utf8');

describe('EQ-SSOT: 12 Bänder', () => {
  it('hat genau 12 Bänder, aufsteigend, mit Typ und Güte', () => {
    expect(EQ_BAND_COUNT).toBe(12);
    expect(EQ_BANDS).toHaveLength(12);
    for (let i = 1; i < EQ_BANDS.length; i++) expect(EQ_BANDS[i].freq).toBeGreaterThan(EQ_BANDS[i - 1].freq);
    for (const b of EQ_BANDS) {
      expect(['lowshelf', 'peaking', 'highshelf']).toContain(b.type);
      expect(b.q).toBeGreaterThan(0);
    }
  });

  it('Backend/PA benutzt dieselben Bänder (kein zweiter Satz)', () => {
    expect(MASTER_EQ_BANDS).toBe(EQ_BANDS);
  });

  it('TODO 2.4 A4: Low/Mid/High-Altpfad ist vollständig entfernt', () => {
    const files = [
      'shared/eqBands.ts',
      'src/core/audio/V2MonitorGraph.ts',
      'src/core/audio/backends/V2LiveSink.ts',
      'src/core/audio/live/V2SinkEngine.ts',
      'src/audio/worklets/v2SinkProcessor.ts',
      'src/utils/audioEngine.ts',
      'src/plugins/adapters/EqPluginAdapter.ts',
      'src/testing/audioProbe.ts',
    ];
    for (const f of files) {
      const src = read(f);
      expect(src, f).not.toMatch(/EQ_MONITOR_BAND_INDEX|v2MasterEq(Low|Mid|High)Db|\bsetMasterEq\(|'master-eq'|setEqBand\('(low|mid|high|hp)'/);
    }
    expect(read('src/plugins/adapters/EqPluginAdapter.ts')).not.toMatch(/numberFromParameters\('(low|mid|high)'/);
    // C2 Rest: kein Per-Quelle-EQ mit Low/Mid/High im Backend-Main und keine Regler dafür.
    expect(read('server/backendMainProcessors.ts')).not.toMatch(/\['low', 'mid', 'high'\]|backend-eq-|eq\.parameters\[band\]/);
    expect(read('src/components/BackendMainProcessorControls.tsx')).not.toMatch(/\['(low|mid|high)', '(Tiefen|Mitten|Höhen)/);
  });

  it('Worklet, Oberfläche, Engine und Adapter lesen die SSOT statt eigener Listen', () => {
    const worklet = read('src/audio/worklets/eqProcessor.ts');
    expect(worklet).toContain("from '../../../shared/eqBands'");
    expect(worklet).toMatch(/const NUM_BANDS = EQ_BAND_COUNT;/);
    expect(worklet).not.toMatch(/NUM_BANDS = 36/);

    const ui = read('src/components/EQPluginTerminal.tsx');
    expect(ui).toMatch(/const BAND_COUNT = EQ_BAND_COUNT;/);
    expect(ui).not.toMatch(/BAND_COUNT = 36/);

    for (const path of ['src/utils/audioEngine.ts', 'src/plugins/adapters/EqPluginAdapter.ts']) {
      const src = read(path);
      expect(src, path).toContain('shared/eqBands');
      expect(src, path).not.toContain('DEFAULT_EQ_FREQS');
    }
  });
});

describe('Alte 36-Band-Stände werden auf 12 Bänder abgebildet', () => {
  it('12 Werte bleiben unverändert, nicht-finite werden aufgefüllt', () => {
    const v = Array.from({ length: 12 }, (_, i) => i - 6);
    expect(toEqBandValues(v, 0)).toEqual(v);
    expect(toEqBandValues([...v.slice(0, 11), 'x'], 0)[11]).toBe(0);
  });

  it('36 Werte: je SSOT-Band der frequenznächste Altwert', () => {
    // Altwert = eigener Index, damit die Zuordnung sichtbar wird.
    const legacy = Array.from({ length: 36 }, (_, i) => i);
    const mapped = toEqBandValues(legacy, 0);
    expect(mapped).toHaveLength(12);
    mapped.forEach((legacyIndex, band) => {
      const target = EQ_BANDS[band].freq;
      const chosen = Math.abs(Math.log(legacyThirdOctaveFreq(legacyIndex) / target));
      for (let j = 0; j < 36; j++) {
        expect(chosen).toBeLessThanOrEqual(Math.abs(Math.log(legacyThirdOctaveFreq(j) / target)) + 1e-12);
      }
    });
  });

  it('andere Längen oder kein Array -> neutrale Werte', () => {
    expect(toEqBandValues([1, 2, 3], 0)).toEqual(Array(12).fill(0));
    expect(toEqBandValues(undefined, 1)).toEqual(Array(12).fill(1));
  });
});
