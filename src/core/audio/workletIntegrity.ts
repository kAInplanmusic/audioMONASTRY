/**
 * Worklet-Integrität: `build-worklets.mjs` erzeugt beim Build je Worklet eine
 * SHA-256 (`public/worklets/integrity.json`), `vite.config.ts` bettet sie als
 * `__WORKLET_INTEGRITY__` ins App-Bundle ein. Vor `addModule()` wird die
 * ausgelieferte Datei geholt und gegen diese Summe geprüft; bei Abweichung wird
 * der Worklet nicht geladen (fail-closed, kein Audio-Code unbekannter Herkunft
 * im Audio-Thread).
 *
 * Was das schützt: veraltete oder halb ausgerollte Worklets (Cache, Teil-
 * Deploy), Beschädigung auf dem Weg, ausgetauschte Dateien auf dem Server ohne
 * neues App-Bundle. Grenze: Die CSP (`script-src 'self'`) erlaubt keine
 * Blob-Module, deshalb lädt `addModule()` die URL danach selbst – aus dem
 * HTTP-Cache derselben Antwort, aber nicht nachweislich dieselben Bytes.
 *
 * Ohne eingebettete Summen (Dev-Server, Tests) wird nicht geprüft.
 */

declare const __WORKLET_INTEGRITY__: Record<string, string> | undefined;

/** Eingebettete Summen (`sha256-<base64>` je Dateiname) oder leer. */
function embeddedWorkletIntegrity(): Record<string, string> {
  return typeof __WORKLET_INTEGRITY__ === 'object' && __WORKLET_INTEGRITY__ !== null ? __WORKLET_INTEGRITY__ : {};
}

export class WorkletIntegrityError extends Error {
  constructor(readonly url: string, readonly expected: string, readonly actual: string) {
    super(`Worklet-Integrität verletzt: ${url} (erwartet ${expected}, erhalten ${actual})`);
    this.name = 'WorkletIntegrityError';
  }
}

function toBase64(bytes: ArrayBuffer): string {
  let bin = '';
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i++) bin += String.fromCharCode(view[i]);
  return btoa(bin);
}

/** `sha256-<base64>` wie im Subresource-Integrity-Format. */
export async function sha256Integrity(data: ArrayBuffer): Promise<string> {
  return `sha256-${toBase64(await crypto.subtle.digest('SHA-256', data))}`;
}

interface VerifyOptions {
  integrity?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

/**
 * Prüft die Datei hinter `url` gegen die eingebettete Summe. Ohne Summe für
 * diese Datei (Dev, neuer Worklet ohne Build) wird nicht geprüft.
 * @throws WorkletIntegrityError bei Abweichung; Netzfehler werden durchgereicht.
 */
export async function verifyWorklet(url: string, options: VerifyOptions = {}): Promise<void> {
  const table = options.integrity ?? embeddedWorkletIntegrity();
  const file = url.split('?')[0].split('/').pop() ?? url;
  const expected = table[file];
  if (!expected) return;
  const res = await (options.fetchImpl ?? fetch)(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`Worklet ${url} nicht abrufbar: HTTP ${res.status}`);
  const actual = await sha256Integrity(await res.arrayBuffer());
  if (actual !== expected) throw new WorkletIntegrityError(url, expected, actual);
}

/** `addModule()` nach bestandener Integritätsprüfung. */
export async function addVerifiedModule(worklet: AudioWorklet, url: string, options: VerifyOptions = {}): Promise<void> {
  await verifyWorklet(url, options);
  await worklet.addModule(url);
}
