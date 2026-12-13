import * as esbuild from 'esbuild';
import path from 'path';
import { fileURLToPath } from 'url';
import { readdir, mkdir, readFile, writeFile } from 'fs/promises';
import { createHash } from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WORKLETS_DIR = path.resolve(__dirname, 'src/audio/worklets');

// Prod: server.ts serviert dist/ statisch -> /worklets/*.js zeigt auf dist/worklets
const DIST_OUTPUT = path.resolve(__dirname, 'dist/worklets');
// Dev: Vite serviert public/ als Root -> /worklets/*.js zeigt auf public/worklets
const PUBLIC_OUTPUT = path.resolve(__dirname, 'public/worklets');

async function buildWorklets() {
  for (const OUTPUT_DIR of [DIST_OUTPUT, PUBLIC_OUTPUT]) {
    await mkdir(OUTPUT_DIR, { recursive: true });
    const files = await readdir(WORKLETS_DIR);

    for (const file of files) {
      if (file.endsWith('.ts')) {
        const inputPath = path.join(WORKLETS_DIR, file);
        const outputPath = path.join(OUTPUT_DIR, file.replace('.ts', '.js'));
        console.log(`Building ${inputPath} -> ${outputPath}`);
        await esbuild.build({
          entryPoints: [inputPath],
          bundle: true,
          outfile: outputPath,
          // IIFE statt ESM: AudioWorklets brauchen kein `export`; Tone.js wickelt
          // addModule in Blob-Loads (classic script) – ein `export {…}` am Ende
          // führt dort zu "Unexpected token 'export'" und bricht die Audio-Init.
          format: 'iife',
          platform: 'browser',
          sourcemap: false,
          minify: true,
        });
      }
    }
  }
  // Worklet-Integrität: SHA-256 je ausgelieferter Datei (SRI-Format). vite.config.ts
  // bettet public/worklets/integrity.json als __WORKLET_INTEGRITY__ ins Bundle ein;
  // der Loader (src/core/audio/workletIntegrity.ts) prüft vor addModule().
  // esbuild baut deterministisch, beide Ausgabeordner haben dieselben Bytes.
  const integrity = {};
  for (const file of (await readdir(PUBLIC_OUTPUT)).sort()) {
    if (!file.endsWith('.js')) continue;
    const bytes = await readFile(path.join(PUBLIC_OUTPUT, file));
    integrity[file] = `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
  }
  const manifest = `${JSON.stringify(integrity, null, 2)}\n`;
  for (const dir of [DIST_OUTPUT, PUBLIC_OUTPUT]) {
    await writeFile(path.join(dir, 'integrity.json'), manifest);
  }
  console.log(`Worklet-Integrität: ${Object.keys(integrity).length} Summen in integrity.json`);
  console.log('Worklets built successfully (dist/worklets + public/worklets)!');
}

buildWorklets().catch((error) => {
  console.error('Error building worklets:', error);
  process.exit(1);
});
