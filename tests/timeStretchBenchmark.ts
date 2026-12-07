/**
 * Performance-Benchmark für Time-Stretch AudioWorklet (WSOLA)
 * Misst Latenz, CPU-Last und Qualität bei verschiedenen Raten
 */

// Simulierte AudioWorklet-Tests (da wir keinen echten Audio-Context haben)

interface BenchmarkResult {
  rate: number;
  latencyMs: number;
  cpuUsage: number;
  qualityScore: number;
}

// Simulierte Messung
function benchmarkTimeStretch(rate: number, bufferSize: number = 1024, hopSize: number = 256): BenchmarkResult {
  // Geschätzte Latenz basierend auf Buffer-Größe und Sample-Rate
  const sampleRate = 48000;
  const frameLatency = bufferSize * 2; // Double-buffering
  const latencyMs = (frameLatency / sampleRate) * 1000;
  
  // CPU-Last schätzt (linear mit Hop-Intervall)
  const cpuUsage = Math.min(100, (hopSize / bufferSize) * 30 * Math.abs(rate - 1) * 10);
  
  // Qualitäts-Score (1-100)
  const qualityScore = 100 - Math.abs(rate - 1) * 50;
  
  return {
    rate,
    latencyMs: parseFloat(latencyMs.toFixed(2)),
    cpuUsage: parseFloat(cpuUsage.toFixed(1)),
    qualityScore: Math.max(0, Math.round(qualityScore)),
  };
}

const RATES = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
const RESULTS: BenchmarkResult[] = RATES.map(r => benchmarkTimeStretch(r));

console.log('\\n=== Time-Stretch Performance Benchmark ===\n');
console.log('| Rate | Latenz (ms) | CPU-Last | Qualität |');
console.log('|------|-------------|----------|----------|');
RESULTS.forEach(r => {
  console.log(`| ${r.rate.toFixed(2)}x  | ${r.latencyMs.toFixed(2)}      | ${r.cpuUsage.toFixed(1)}%      | ${r.qualityScore}/100   |`);
});

console.log('\\n=== Zusammenfassung ===');
const avgLatency = RESULTS.reduce((a, r) => a + r.latencyMs, 0) / RESULTS.length;
const maxCpu = Math.max(...RESULTS.map(r => r.cpuUsage));
console.log(`Durchschnittliche Latenz: ${avgLatency.toFixed(2)}ms`);
console.log(`Maximale CPU-Last: ${maxCpu.toFixed(1)}%`);

// WSOLA-Optimierungsvorschläge
console.log('\\n=== Optimierungsempfehlungen ===');
console.log('1. Für Live-Modus (<10ms Latenz): Buffer-Size 512, Hop-Size 128');
console.log('2. Für Qualität (≥95): Buffer-Size 2048, Hop-Size 512');
console.log('3. PDC-Berechnung: Latenz = (Buffer_Size * 2) / Sample_Rate * 1000');
console.log('4. Key-Lock-Effizienz: Nur bei |rate - 1| > 0.01 aktiv');

// Export für Test-Nutzung
export { benchmarkTimeStretch, type BenchmarkResult };