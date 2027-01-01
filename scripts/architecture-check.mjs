#!/usr/bin/env node
/**
 * Architecture Coupling & Cycle Check
 * ====================================
 * Analysiert Kopplungen und Zyklen zwischen:
 *   - Frontend Worklets (src/audio/worklets/*.ts, src/core/audio/worklets/*.ts)
 *   - Server Transport (src/core/transport/*.ts)
 *   - WorkletGraphRuntime & Adapters (src/core/audio/WorkletGraphRuntime.ts, backends/WorkletAdapter.ts)
 *   - AudioEngine Integration (src/utils/audioEngine.ts)
 * 
 * Findet:
 *   - Zirkuläre Imports
 *   - Bidirektionale Abhängigkeiten zwischen Worklet- und Transport-Layer
 *   - Verletzungen der Layer-Trennung (Worklet → Transport oder Transport → Worklet)
 *   - Interface-Grenzüberschreitungen
 */

import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, extname } from 'node:path';

const ROOT = resolve(process.cwd(), 'src');
const LAYERS = {
  worklets: 'src/audio/worklets',
  workletsCore: 'src/core/audio/worklets',
  workletRuntime: 'src/core/audio/WorkletGraphRuntime.ts',
  workletAdapter: 'src/core/audio/backends/WorkletAdapter.ts',
  transport: 'src/core/transport',
  audioEngine: 'src/utils/audioEngine.ts',
  server: 'server',
};

function walkDir(dir, exts = ['.ts', '.tsx']) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkDir(full, exts));
    } else if (exts.includes(extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

function getLayer(file) {
  const rel = relative(ROOT, file);
  if (rel.startsWith('audio/worklets/')) return 'worklets';
  if (rel.startsWith('core/audio/worklets/')) return 'worklets-core';
  if (rel === 'core/audio/WorkletGraphRuntime.ts') return 'worklet-runtime';
  if (rel === 'core/audio/backends/WorkletAdapter.ts') return 'worklet-adapter';
  if (rel.startsWith('core/transport/')) return 'transport';
  if (rel === 'utils/audioEngine.ts') return 'audio-engine';
  if (rel.startsWith('server/')) return 'server';
  return 'other';
}

function extractImports(content, file) {
  const imports = [];
  const lines = content.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    const match = trimmed.match(/^import\s+.*?\s+from\s+['"]([^'"]+)['"]/);
    if (match) imports.push(match[1]);
    const match2 = trimmed.match(/^export\s+.*?\s+from\s+['"]([^'"]+)['"]/);
    if (match2) imports.push(match2[1]);
  }
  return imports;
}

function resolveImport(importee, importer) {
  if (importee.startsWith('.')) {
    const dir = resolve(importer, '..');
    let resolved = resolve(dir, importee);
    for (const ext of ['', '.ts', '.tsx', '/index.ts']) {
      const candidate = resolved + ext;
      try {
        readFileSync(candidate);
        return candidate;
      } catch {
        // continue
      }
    }
    return null;
  }
  return null;
}

function buildGraph() {
  const allFiles = [
    ...walkDir(resolve(ROOT, 'audio/worklets')),
    ...walkDir(resolve(ROOT, 'core/audio/worklets')),
    ...walkDir(resolve(ROOT, 'core/transport')),
  ];
  
  const keyFiles = [
    resolve(ROOT, 'core/audio/WorkletGraphRuntime.ts'),
    resolve(ROOT, 'core/audio/backends/WorkletAdapter.ts'),
    resolve(ROOT, 'utils/audioEngine.ts'),
  ].filter(f => {
    try { readFileSync(f); return true; } catch { return false; }
  });
  
  allFiles.push(...keyFiles);
  
  const nodes = new Set();
  const edges = [];
  
  for (const file of allFiles) {
    nodes.add(file);
    const content = readFileSync(file, 'utf-8');
    const imports = extractImports(content, file);
    const layerFrom = getLayer(file) ?? 'unknown';
    
    for (const imp of imports) {
      const resolved = resolveImport(imp, file);
      if (resolved) {
        nodes.add(resolved);
        const layerTo = getLayer(resolved) ?? 'unknown';
        edges.push({
          from: file,
          to: resolved,
          layerFrom,
          layerTo,
          isCrossLayer: layerFrom !== layerTo && layerFrom !== 'unknown' && layerTo !== 'unknown',
        });
      }
    }
  }
  
  return { nodes, edges };
}

function findCycles(edges) {
  const adj = new Map();
  for (const e of edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
  
  const cycles = [];
  const visited = new Set();
  const recStack = new Set();
  const path = [];
  
  function dfs(node) {
    visited.add(node);
    recStack.add(node);
    path.push(node);
    
    const neighbors = adj.get(node) ?? [];
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor)) {
        dfs(neighbor);
      } else if (recStack.has(neighbor)) {
        const idx = path.indexOf(neighbor);
        if (idx >= 0) {
          const cyclePath = [...path.slice(idx), neighbor];
          const cycleLayers = cyclePath.map(n => getLayer(n) ?? 'unknown');
          const key = cyclePath.sort().join('>');
          if (!cycles.some(c => c.path.sort().join('>') === key)) {
            cycles.push({ path: cyclePath, layers: cycleLayers });
          }
        }
      }
    }
    
    recStack.delete(node);
    path.pop();
  }
  
  for (const node of adj.keys()) {
    if (!visited.has(node)) dfs(node);
  }
  
  return cycles;
}

function analyzeCrossLayerEdges(edges) {
  const crossEdges = edges.filter(e => e.isCrossLayer);
  
  console.log('\n=== Cross-Layer Dependencies ===');
  if (crossEdges.length === 0) {
    console.log('Keine Cross-Layer-Abhängigkeiten gefunden. ✓');
    return;
  }
  
  const byLayerPair = new Map();
  for (const e of crossEdges) {
    const key = `${e.layerFrom} → ${e.layerTo}`;
    if (!byLayerPair.has(key)) byLayerPair.set(key, []);
    byLayerPair.get(key).push(e);
  }
  
  for (const [pair, es] of byLayerPair) {
    console.log(`\n${pair} (${es.length} edges):`);
    for (const e of es.slice(0, 10)) {
      const from = relative(ROOT, e.from);
      const to = relative(ROOT, e.to);
      console.log(`  ${from} → ${to}`);
    }
    if (es.length > 10) console.log(`  ... und ${es.length - 10} weitere`);
  }
  
  const critical = crossEdges.filter(e => 
    (e.layerFrom === 'transport' && (e.layerTo === 'worklets' || e.layerTo === 'worklets-core')) ||
    ((e.layerFrom === 'worklets' || e.layerFrom === 'worklets-core') && e.layerTo === 'transport')
  );
  
  if (critical.length > 0) {
    console.log('\n⚠️  KRITISCH: Direkte Transport ↔ Worklet Kopplung:');
    for (const e of critical) {
      console.log(`  ${relative(ROOT, e.from)} (${e.layerFrom}) → ${relative(ROOT, e.to)} (${e.layerTo})`);
    }
  }
}

function checkInterfaceBoundaries(edges) {
  console.log('\n=== Interface Boundary Check ===');
  
  const adapterEdges = edges.filter(e => e.from.includes('WorkletAdapter'));
  const transportImports = adapterEdges.filter(e => e.layerTo === 'transport');
  if (transportImports.length > 0) {
    console.log('⚠️  WorkletAdapter importiert aus Transport-Layer:');
    for (const e of transportImports) console.log(`  ${relative(ROOT, e.from)} → ${relative(ROOT, e.to)}`);
  } else {
    console.log('✓ WorkletAdapter importiert NICHT aus Transport-Layer');
  }
  
  const runtimeEdges = edges.filter(e => e.from.includes('WorkletGraphRuntime'));
  const runtimeTransportImports = runtimeEdges.filter(e => e.layerTo === 'transport');
  if (runtimeTransportImports.length > 0) {
    console.log('⚠️  WorkletGraphRuntime importiert aus Transport-Layer:');
    for (const e of runtimeTransportImports) console.log(`  ${relative(ROOT, e.from)} → ${relative(ROOT, e.to)}`);
  } else {
    console.log('✓ WorkletGraphRuntime importiert NICHT aus Transport-Layer');
  }
  
  const engineEdges = edges.filter(e => e.from.includes('audioEngine.ts'));
  const engineWorkletImports = engineEdges.filter(e => 
    e.layerTo === 'worklets' || e.layerTo === 'worklets-core'
  );
  if (engineWorkletImports.length > 0) {
    console.log('⚠️  audioEngine importiert direkt aus Worklets (sollte über WorkletGraphRuntime gehen):');
    for (const e of engineWorkletImports) console.log(`  ${relative(ROOT, e.from)} → ${relative(ROOT, e.to)}`);
  } else {
    console.log('✓ audioEngine importiert NICHT direkt aus Worklets');
  }
  
  const serverTransportEdges = edges.filter(e => e.from.includes('/server/'));
  const serverWorkletImports = serverTransportEdges.filter(e => 
    e.layerTo === 'worklets' || e.layerTo === 'worklets-core'
  );
  if (serverWorkletImports.length > 0) {
    console.log('⚠️  Server transport importiert Frontend Worklets:');
    for (const e of serverWorkletImports) console.log(`  ${relative(ROOT, e.from)} → ${relative(ROOT, e.to)}`);
  } else {
    console.log('✓ Server transport importiert NICHT Frontend Worklets');
  }
}

function printSummary(edges, cycles) {
  console.log('\n=== Zusammenfassung ===');
  const allFiles = new Set([...edges.map(e => e.from), ...edges.map(e => e.to)]);
  console.log(`Dateien analysiert: ${allFiles.size}`);
  console.log(`Import-Kanten gesamt: ${edges.length}`);
  console.log(`Cross-Layer-Kanten: ${edges.filter(e => e.isCrossLayer).length}`);
  console.log(`Zyklen gefunden: ${cycles.length}`);
  
  if (cycles.length > 0) {
    console.log('\nZyklen:');
    for (const c of cycles) {
      console.log(`  ${c.path.map(p => relative(ROOT, p)).join(' → ')}`);
      console.log(`  Layer: ${c.layers.join(' → ')}`);
    }
  }
}

async function main() {
  console.log('Architecture Coupling & Cycle Check');
  console.log('====================================\n');
  
  const { edges } = buildGraph();
  const cycles = findCycles(edges);
  
  analyzeCrossLayerEdges(edges);
  checkInterfaceBoundaries(edges);
  printSummary(edges, cycles);
  
  if (cycles.length > 0) {
    console.log('\n❌ Zyklen gefunden - Architecture Review erforderlich');
    process.exitCode = 1;
  } else {
    console.log('\n✅ Keine Zyklen gefunden');
  }
}

main().catch(e => {
  console.error('Fehler:', e);
  process.exit(1);
});