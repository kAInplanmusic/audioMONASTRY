/**
 * Betreiber 2026-12-29: eqMONK 10 Bänder, masterMONK 15, eine Quelle (shared/eqBands.ts).
 * ============================================================================
 * Bis 2026-12-02: eqMONK-Oberfläche und Worklet 36 Bänder, Engine/Adapter eine eigene
 * 12er-Liste (30…16000 Hz), Backend/PA eine dritte (40…20000 Hz). Die Engine
 * nahm von den 36 UI-Bändern nur die ersten 12 (20–200 Hz).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EQ_BAND_COUNT,
  EQ_BANDS,
  MASTER_EQ_BAND_COUNT,
  MASTER_EQ_BANDS,
  legacyThirdOctaveFreq,
  sanitizeEqBandGains,
  toEqBandQs,
  toEqBandValues,
} from '../shared/eqBands';

const read = (path: string) => readFileSync(path, 'utf8');

describe('EQ-SSOT: 10 Bänder eqMONK, 15 Bänder masterMONK', () => {
  it('beide Sätze haben die richtige Zahl, aufsteigend, mit Typ und Güte', () => {
    expect(EQ_BAND_COUNT).toBe(10);
    expect(MASTER_EQ_BAND_COUNT).toBe(15);
    for (const [bands, count] of [[EQ_BANDS, 10], [MASTER_EQ_BANDS, 15]] as const) {
      expect(bands).toHaveLength(count);
      for (let i = 1; i < bands.length; i++) expect(bands[i].freq).toBeGreaterThan(bands[i - 1].freq);
      for (const b of bands) {
        expect(b.freq).toBeGreaterThanOrEqual(20);
        expect(b.freq).toBeLessThanOrEqual(20000);
        expect(['lowshelf', 'peaking', 'highshelf']).toContain(b.type);
        expect(b.q).toBeGreaterThan(0);
      }
    }
  });

  it('Backend/PA benutzt dieselben Bänder (kein zweiter Satz)', () => {
    const src = read('server/backendMainProcessors.ts');
    expect(src).toMatch(/MASTER_EQ_SPECS = EQ_BANDS\.map/);
    expect(src).toContain("from '../shared/eqBands'");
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

describe('Alte Stände werden auf die Bandsätze abgebildet', () => {
  it('passende Anzahl bleibt unverändert, nicht-finite werden aufgefüllt', () => {
    const v = Array.from({ length: 10 }, (_, i) => i - 5);
    expect(toEqBandValues(v, 0)).toEqual(v);
    expect(toEqBandValues([...v.slice(0, 9), 'x'], 0)[9]).toBe(0);
    const m = Array.from({ length: 15 }, (_, i) => i - 7);
    expect(toEqBandValues(m, 0, MASTER_EQ_BANDS)).toEqual(m);
    expect(sanitizeEqBandGains(m, new Array(15), 15)).toBe(true);
    expect(sanitizeEqBandGains(m, new Array(15))).toBe(false);
  });

  it('12 Werte (Stand bis 2026-12-29): je Band der frequenznächste Altwert, Güten fallen auf den Standard', () => {
    const old = [40, 80, 150, 300, 500, 1000, 2500, 4000, 8000, 12000, 16000, 20000];
    // Altwert = eigene Frequenz, damit die Zuordnung sichtbar wird.
    expect(toEqBandValues(old, 0)).toEqual([40, 80, 150, 300, 500, 1000, 2500, 4000, 8000, 16000]);
    expect(toEqBandQs(Array(12).fill(7))).toEqual(EQ_BANDS.map((b) => b.q));
    expect(toEqBandQs(Array(10).fill(7))).toEqual(Array(10).fill(7));
  });

  it('36 Werte: je SSOT-Band der frequenznächste Altwert', () => {
    // Altwert = eigener Index, damit die Zuordnung sichtbar wird.
    const legacy = Array.from({ length: 36 }, (_, i) => i);
    const mapped = toEqBandValues(legacy, 0);
    expect(mapped).toHaveLength(10);
    mapped.forEach((legacyIndex, band) => {
      const target = EQ_BANDS[band].freq;
      const chosen = Math.abs(Math.log(legacyThirdOctaveFreq(legacyIndex) / target));
      for (let j = 0; j < 36; j++) {
        expect(chosen).toBeLessThanOrEqual(Math.abs(Math.log(legacyThirdOctaveFreq(j) / target)) + 1e-12);
      }
    });
  });

  it('andere Längen oder kein Array -> neutrale Werte', () => {
    expect(toEqBandValues([1, 2, 3], 0)).toEqual(Array(10).fill(0));
    expect(toEqBandValues(undefined, 1)).toEqual(Array(10).fill(1));
  });
});
