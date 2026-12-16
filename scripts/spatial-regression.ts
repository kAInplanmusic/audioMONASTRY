/**
 * spatialMONK Audio-Regression (WhitePaper Abschnitt 11)
 * =======================================================
 * Deterministischer Offline-Render des spatial-processors in Node:
 *   - Impuls bei Azimut -90/0/+90, Qualität low + medium
 *   - prüft ILD-Dominanz und ITD (rechtes Ohr führt bei +90°)
 *   - schreibt Vergleichs-WAVs nach test-results/spatial-regression/
 *
 * Zusätzlich (SP-P1-08) die VirtualSpatialOutput 16+2 (simuliert, keine
 * Hardware-Aussage): Impuls, Kanal-ID, FFT der LR4-Summe, Mute-Automation
 * (10-ms-Rampe), 18-Kanal-WAV und deterministische Goldens
 * (`tests/fixtures/spatial-regression-goldens.json`, SHA-256 über auf 1e-6
 * quantisierte Samples). `--update-goldens` schreibt sie neu.
 *
 * Aufruf: npx tsx scripts/spatial-regression.ts
 * Exit: 0 = ok, 1 = Regression
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Worklet-Global bereitstellen, BEVOR das Modul geladen wird.
(globalThis as any).sampleRate = 48000;

const SAMPLE_RATE = 48000;
const BLOCK = 128;
const BLOCKS = 8; // 1024 Samples (~21 ms)
const TOTAL = BLOCK * BLOCKS;

function writeWav(file: string, left: Float32Array, right: Float32Array): void {
  const numSamples = left.length;
  const buffer = Buffer.alloc(44 + numSamples * 4);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + numSamples * 4, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(2, 22); // stereo
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(numSamples * 4, 40);
  for (let i = 0; i < numSamples; i++) {
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(left[i] * 32767))), 44 + i * 4);
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(right[i] * 32767))), 46 + i * 4);
  }
  writeFileSync(file, buffer);
}

function argmaxAbs(a: Float32Array): number {
  let best = 0;
  let bestIdx = 0;
  for (let i = 0; i < a.length; i++) {
    const v = Math.abs(a[i]);
    if (v > best) { best = v; bestIdx = i; }
  }
  return bestIdx;
}

function peak(a: Float32Array): number {
  let best = 0;
  for (let i = 0; i < a.length; i++) best = Math.max(best, Math.abs(a[i]));
  return best;
}

async function main(): Promise<void> {
  const { SpatialProcessor } = await import('../src/audio/worklets/spatialProcessor.ts');

  const outDir = path.resolve(process.cwd(), 'test-results/spatial-regression');
  mkdirSync(outDir, { recursive: true });

  const scenarios: { az: number; quality: 'low' | 'medium' }[] = [
    { az: -90, quality: 'low' },
    { az: 0, quality: 'low' },
    { az: 90, quality: 'low' },
    { az: -90, quality: 'medium' },
    { az: 90, quality: 'medium' },
  ];

  for (const sc of scenarios) {
    const p = new SpatialProcessor();
    p.port.postMessage({ cmd: 'setGlobal', quality: sc.quality, listenerRot: 0, masterGain: 1 });
    p.port.postMessage({ cmd: 'addSource', id: 1, name: 'imp', az: sc.az, el: 0, dist: 1, gain: 1 });

    const outL = new Float32Array(TOTAL);
    const outR = new Float32Array(TOTAL);
    for (let b = 0; b < BLOCKS; b++) {
      const inL = new Float32Array(BLOCK);
      if (b === 0) inL[0] = 1; // Impuls
      const inputs: Float32Array[][] = [[inL]];
      const blockL = new Float32Array(BLOCK);
      const blockR = new Float32Array(BLOCK);
      const outputs: Float32Array[][] = [[blockL, blockR]];
      p.process(inputs, outputs);
      outL.set(blockL, b * BLOCK);
      outR.set(blockR, b * BLOCK);
    }

    const lPeak = peak(outL);
    const rPeak = peak(outR);
    const lIdx = argmaxAbs(outL);
    const rIdx = argmaxAbs(outR);

    if (sc.az === -90) {
      assert.ok(lPeak > rPeak * 2, `az -90 (${sc.quality}): links muss dominieren (L=${lPeak.toFixed(3)}, R=${rPeak.toFixed(3)})`);
    }
    if (sc.az === 0) {
      const ratio = Math.max(lPeak, rPeak) / Math.max(1e-6, Math.min(lPeak, rPeak));
      assert.ok(ratio < 1.25, `az 0 (${sc.quality}): Mitte muss ausgeglichen sein (Ratio=${ratio.toFixed(3)})`);
    }
    if (sc.az === 90) {
      assert.ok(rPeak > lPeak * 2, `az +90 (${sc.quality}): rechts muss dominieren (L=${lPeak.toFixed(3)}, R=${rPeak.toFixed(3)})`);
      if (sc.quality === 'low') {
        const itd = lIdx - rIdx;
        assert.ok(itd >= 25 && itd <= 35, `az +90 low: ITD rechts führt ~30 Samples (ist=${itd})`);
      }
    }

    writeWav(path.join(outDir, `az${sc.az}_${sc.quality}.wav`), outL, outR);
    console.log(`ok az=${sc.az} quality=${sc.quality} L=${lPeak.toFixed(3)} R=${rPeak.toFixed(3)} Lidx=${lIdx} Ridx=${rIdx}`);
  }

  await virtualOutputRegression(outDir);
  console.log(`\nspatialMONK Regression ok – WAVs in ${outDir}`);
}

function writeWavN(file: string, channels: Float32Array[], sr: number): void {
  const n = channels[0].length, ch = channels.length, bytes = n * ch * 4;
  const b = Buffer.alloc(44 + bytes);
  b.write('RIFF', 0); b.writeUInt32LE(36 + bytes, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(3, 20); b.writeUInt16LE(ch, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * ch * 4, 28); b.writeUInt16LE(ch * 4, 32); b.writeUInt16LE(32, 34);
  b.write('data', 36); b.writeUInt32LE(bytes, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) b.writeFloatLE(channels[c][i], 44 + (i * ch + c) * 4);
  writeFileSync(file, b);
}

function digest(chs: Float32Array[]): string {
  const h = createHash('sha256');
  for (const c of chs) {
    const q = new Int32Array(c.length);
    for (let i = 0; i < c.length; i++) q[i] = Math.round(c[i] * 1e6);
    h.update(Buffer.from(q.buffer));
  }
  return h.digest('hex');
}

/** Betrag/Phase per DFT bei `hz` (FFT-Prüfpunkte der Impulsantwort). */
function spectrum(x: Float32Array, hz: number, sr: number): { db: number; ph: number } {
  let re = 0, im = 0; const w = 2 * Math.PI * hz / sr;
  for (let n = 0; n < x.length; n++) { re += x[n] * Math.cos(w * n); im -= x[n] * Math.sin(w * n); }
  return { db: 20 * Math.log10(Math.hypot(re, im)), ph: Math.atan2(im, re) };
}

async function virtualOutputRegression(outDir: string): Promise<void> {
  const { createVirtualSpatialOutputRing, VirtualSpatialOutputWriter, VSO_BLOCK } =
    await import('../src/core/spatial/v2/virtualSpatialOutput.ts');
  const { defaultSubAssignment } = await import('../src/core/spatial/v2/bassManagement.ts');
  const SR = 48000, SATS = 16, SUBS = 2, BLK = 64, LEN = BLK * VSO_BLOCK;
  const run = (fill: (inp: Float32Array[], b: number) => void, gates?: (w: InstanceType<typeof VirtualSpatialOutputWriter>, b: number) => void) => {
    const w = new VirtualSpatialOutputWriter(createVirtualSpatialOutputRing(SATS, SUBS, SR, false));
    w.reset();
    const inp = Array.from({ length: SATS }, () => new Float32Array(VSO_BLOCK));
    const out = Array.from({ length: SATS + SUBS }, () => new Float32Array(LEN));
    for (let b = 0; b < BLK; b++) {
      for (const c of inp) c.fill(0);
      fill(inp, b); gates?.(w, b);
      w.process(inp, (b + 1) * VSO_BLOCK);
      for (let d = 0; d < SATS + SUBS; d++) out[d].set(w.device[d], b * VSO_BLOCK);
    }
    return out;
  };
  const assign = defaultSubAssignment(SATS, SUBS);
  const results: Record<string, string> = {};

  // 1) Impuls + FFT: SAT + eigener SUB summiert flach und phasengleich.
  const imp = run((inp, b) => { if (b === 0) inp[4][0] = 1; });
  const sum = imp[4].map((x, i) => x + imp[SATS + assign[4]][i]);
  for (const f of [30, 80, 250, 1000, 8000]) {
    const s = spectrum(sum, f, SR);
    assert.ok(Math.abs(s.db) < 0.05, `VSO LR4-Summe bei ${f} Hz nicht flach (${s.db.toFixed(3)} dB)`);
  }
  for (let d = 0; d < SATS + SUBS; d++)
    if (d !== 4 && d !== SATS + assign[4]) assert.ok(imp[d].every((x) => x === 0), `Impuls leckt auf Gerätekanal ${d + 1}`);
  results.impulse = digest(imp);
  writeWavN(path.join(outDir, 'vso16p2_impulse_sat05.wav'), imp, SR);

  // 2) Kanal-ID: 1-kHz-Burst mit Pegel (c+1)/32 auf jedem Satelliten.
  const id = run((inp, b) => { for (let c = 0; c < SATS; c++) for (let i = 0; i < VSO_BLOCK; i++) inp[c][i] = (c + 1) / 32 * Math.sin(2 * Math.PI * 1000 * (b * VSO_BLOCK + i) / SR); });
  for (let c = 0; c < SATS; c++) {
    let pk = 0; for (let i = LEN / 2; i < LEN; i++) pk = Math.max(pk, Math.abs(id[c][i]));
    assert.ok(Math.abs(pk - (c + 1) / 32) < 0.01 * (c + 1) / 32 + 1e-3, `Kanal-ID SAT${c + 1}: Pegel ${pk.toFixed(4)}`);
  }
  results.channelId = digest(id);
  writeWavN(path.join(outDir, 'vso16p2_channel_id.wav'), id, SR);

  // 3) Automation: Mute auf SAT01 ab Block 16, Unmute ab Block 40 (10-ms-Rampe, kein Sprung).
  const auto = run((inp, b) => { for (let i = 0; i < VSO_BLOCK; i++) inp[0][i] = 0.5 * Math.sin(2 * Math.PI * 1000 * (b * VSO_BLOCK + i) / SR); }, (w, b) => {
    if (b === 16) w.setChannelGates(Array.from({ length: SATS }, (_, c) => (c === 0 ? 0 : 1)));
    if (b === 40) w.setChannelGates(new Array(SATS).fill(1));
  });
  const ramp = 480; // 10 ms @ 48 kHz
  const before = 16 * VSO_BLOCK;
  let tail = 0;
  for (let i = before + ramp + 2 * VSO_BLOCK; i < 40 * VSO_BLOCK; i++) tail = Math.max(tail, Math.abs(auto[0][i]));
  assert.ok(tail < 1e-3, `Mute-Automation: SAT01 nach Rampe nicht stumm (${tail})`);
  // Lineare 10-ms-Hüllkurve: nie über der Rampe (kein Sprung, kein Überschwingen).
  for (let i = before; i < before + ramp; i++) {
    const env = 0.5 * Math.max(0, 1 - (i - before) / ramp);
    assert.ok(Math.abs(auto[0][i]) <= env + 0.02, `Mute-Automation über der Rampe bei Sample ${i - before}`);
  }
  let back = 0;
  for (let i = 40 * VSO_BLOCK + ramp + 4 * VSO_BLOCK; i < LEN; i++) back = Math.max(back, Math.abs(auto[0][i]));
  assert.ok(Math.abs(back - 0.5) < 0.01, `Unmute-Automation: Pegel ${back}`);
  results.automation = digest(auto);
  writeWavN(path.join(outDir, 'vso16p2_mute_automation.wav'), auto, SR);

  const goldenFile = path.resolve(process.cwd(), 'tests/fixtures/spatial-regression-goldens.json');
  if (process.argv.includes('--update-goldens') || !existsSync(goldenFile)) {
    if (!process.argv.includes('--update-goldens')) throw new Error(`Goldens fehlen: ${goldenFile} (mit --update-goldens erzeugen)`);
    writeFileSync(goldenFile, JSON.stringify({ format: 'spatial-regression-goldens', version: 1, vso16p2: results }, null, 2) + '\n');
    console.log(`Goldens geschrieben: ${goldenFile}`);
    return;
  }
  const golden = JSON.parse(readFileSync(goldenFile, 'utf8')).vso16p2 as Record<string, string>;
  for (const [k, v] of Object.entries(results)) assert.equal(v, golden[k], `Golden ${k} abweichend`);
  console.log(`ok VSO 16+2: Impuls/FFT/Kanal-ID/Automation, Goldens ${Object.keys(results).join(', ')}`);
}

main().catch((e) => {
  console.error('spatialMONK Regression FAILED:', e);
  process.exit(1);
});
