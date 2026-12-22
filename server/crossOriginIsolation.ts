/**
 * Cross-Origin-Isolation (TODO K2 / Live-Mandat).
 *
 * Ohne COOP/COEP ist `crossOriginIsolated` false, SharedArrayBuffer fehlt und der
 * latenzarme Audio-Ring fällt auf Nachrichten-Transport zurück. Der Node-Server
 * setzt die Header deshalb für jede Antwort (HTML, Assets, Worklets, WASM).
 *
 * COEP-Default ist `credentialless`: fremde Medien (R2/Supabase) ohne
 * CORP-Header laden weiter (ohne Cookies). `COEP_MODE=require-corp` schaltet die
 * strenge Variante. CORP `same-origin` markiert eigene Ressourcen explizit.
 *
 * Ausnahme WebKit (Safari und JEDER Browser auf iPhone/iPad): kennt `credentialless` nicht, die Seite wäre
 * nicht isoliert. GEMESSEN 2026-12-22: SharedArrayBuffer fehlte, der Ausgangs-Prozessor brach ab, das
 * iPhone blieb stumm. WebKit bekommt deshalb immer `require-corp`.
 */
export type CoepMode = 'credentialless' | 'require-corp';

export function isWebKitBrowser(userAgent: string): boolean {
  return /AppleWebKit\//.test(userAgent) && !/(?:Chrome|Chromium|Edg|Android)[/ ]/.test(userAgent);
}

export function resolveCoepMode(env: Record<string, string | undefined>, userAgent = ''): CoepMode {
  if (isWebKitBrowser(userAgent)) return 'require-corp';
  return (env.COEP_MODE ?? '').trim() === 'require-corp' ? 'require-corp' : 'credentialless';
}

export function buildCrossOriginIsolationHeaders(
  env: Record<string, string | undefined>,
  userAgent = '',
): Record<string, string> {
  return {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': resolveCoepMode(env, userAgent),
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}
