import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import {existsSync, readFileSync} from 'node:fs';

// UI2-P1-005: EINE Versionsquelle. Die Oberflaeche liest die Version aus
// package.json (ueber __APP_VERSION__), statt sie im Code zu wiederholen.
const APP_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version as string;

/**
 * Worklet-Integrität (TODO 7): SHA-256 je Worklet aus build-worklets.mjs, nur im
 * Produktions-Build eingebettet. `npm run build` baut die Worklets deshalb VOR
 * `vite build`. Im Dev-Server bleibt die Tabelle leer (Worklets ändern sich dort).
 */
function workletIntegrity(command: string): Record<string, string> {
  if (command !== 'build') return {};
  const file = new URL('./public/worklets/integrity.json', import.meta.url);
  if (!existsSync(file)) {
    throw new Error('public/worklets/integrity.json fehlt – vor `vite build` `node build-worklets.mjs` ausführen (npm run build tut das).');
  }
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

/**
 * Nur diese Umgebungsvariablen duerfen ins Browser-Bundle. Vite bettet sonst JEDE `VITE_*`-Variable
 * ein, sobald ein Modul `import.meta.env` als Ganzes liest. Cloud-Zugaenge (Supabase, R2) gehoeren
 * nicht dazu: der Browser fragt nur den eigenen Server (Betreiber 2026-12-29).
 */
const CLIENT_ENV_PREFIXES = ['VITE_API_', 'VITE_ENABLE_', 'VITE_ICE_', 'VITE_SFU_', 'VITE_SIGNALING_', 'VITE_SOCKET_IO_', 'VITE_TURN_', 'VITE_V2_'];

export default defineConfig(({ command }) => {
  return {
    envPrefix: CLIENT_ENV_PREFIXES,
    plugins: [
      react(),
      tailwindcss(),
      // UI2-P1-005: auch der Seitentitel liest die Version aus package.json.
      { name: 'app-version-html', transformIndexHtml: (html: string) => html.replaceAll('%APP_VERSION%', APP_VERSION) },
    ],
    define: { __APP_VERSION__: JSON.stringify(APP_VERSION), __WORKLET_INTEGRITY__: JSON.stringify(workletIntegrity(command)) },
    build: {
      // P2-5 Bundle-Diät: modernes Browser-Target (Chrome/Edge/Firefox/Safari
      // der Plattform-Matrix) statt ES2020-Downleveling. Spart Transpilierungs-
      // Helfer und hält das UI-Budget < 1,5 MB.
      target: 'esnext',
      // PERF-P1-002 (2026-09-21): public/ NICHT komplett nach dist/ kopieren.
      // Vite kopierte bisher 3,7 GB (data/orchestral, music, models) mit – reine
      // Plattenarbeit (Build 5:45 min bei 25 s CPU). Diese Baeume kommen im
      // Betrieb aus dem Medien-Overlay (docker-compose.media.yml) und fehlen im
      // Image ohnehin (.dockerignore). Das Kopieren uebernimmt
      // scripts/build-public-assets.mjs (dieselbe Auswahl, Overlay-Baeume als
      // Symlink, damit `npm start` lokal unveraendert laeuft).
      copyPublicDir: false,
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        // Pakete, die sich gegenseitig laden, brechen erst im Browser („Cannot access … before initialization“).
        onLog(level, log, handler) {
          if (log.code === 'CIRCULAR_CHUNK') throw new Error(log.message);
          handler(level, log);
        },
        output: {
          // #4 Bundle-Splitting: schwere Pfade (Tone, Audio-Kern, AI, React)
          // als eigene Chunks – paralleles Laden + bessere Caches.
          manualChunks(id) {
            if (id.includes('node_modules/tone') || id.includes('node_modules/@tonejs')) return 'tone';
            if (id.includes('node_modules/react') || id.includes('node_modules/react-dom') || id.includes('node_modules/scheduler')) return 'react';
            if (id.includes('node_modules/lucide')) return 'icons';
            // L-5/T-0014: Schwergewichte aus dem vendor-Chunk herauslösen –
            // jeder dieser Blöcke ist >100 kB und wird nur in bestimmten
            // Flows gebraucht (bessere Cache-Hit-Rate, paralleler Ladevorgang).
            if (id.includes('node_modules/onnxruntime-web') || id.includes('node_modules/onnxruntime-common')) return 'onnx';
            if (id.includes('node_modules/mediasoup-client')) return 'mediasoup';
            if (id.includes('node_modules/@supabase') || id.includes('node_modules/@supabase/postgrest-js')) return 'supabase';
            if (id.includes('node_modules/motion') || id.includes('node_modules/framer-motion')) return 'motion';
            if (id.includes('node_modules/socket.io')) return 'socketio';
            // Nur beim Laden eines eigenen Kopfprofils (SOFA).
            if (id.includes('node_modules/jsfive') || id.includes('node_modules/pako')) return 'sofa';
            if (id.includes('node_modules')) return 'vendor';
            if (id.includes('/src/utils/audioEngine') || id.includes('/src/core/audio') || id.includes('/src/core/instrument') || id.includes('/src/audio/')) return 'audio-core';
            // Kein eigenes KI-Paket: KI-Befehle und Audio-Kern teilen sich Module (EQ-Bänder, Mastering-Kette).
            // Als zwei Pakete luden sie sich gegenseitig, und die gebaute App startete nicht (2026-12-29).
            return undefined;
          },
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      // Cross-Origin-Isolation wie in Produktion (Caddy setzt dieselben Header).
      // Ohne COOP/COEP gibt es keinen SharedArrayBuffer → keine V2-Meter, keine
      // Capture-Ringe, und das UI-Audit (scripts/audit/ui-audio-audit.cjs) kann
      // das MAIN-Signal nicht messen. Dev muss sich wie Prod verhalten.
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      },
      // Backend (server.ts, Port 8080) unter demselben Origin wie die UI.
      // Der Client verbindet Signaling/Store relativ zum Origin; ohne Proxy
      // gibt es im Dev keine Session → keine Plugin-Locks → Mixer bleibt
      // eingeklappt und Bedienflächen sind nicht prüfbar.
      proxy: {
        '/api': { target: 'http://127.0.0.1:8080', changeOrigin: false },
        '/webrtc-signaling': { target: 'http://127.0.0.1:8080', ws: true, changeOrigin: false },
      },
    },
  };
});
