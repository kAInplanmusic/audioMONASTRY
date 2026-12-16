import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * `.env` im Arbeitsverzeichnis selbst einlesen (Skripte unter `npm run`).
 *
 * `npm run` reicht keine .env durch, und `process.env` ist auf dem
 * Entwicklungsrechner leer. Gelesen wird nur, was noch nicht gesetzt ist –
 * eine echte Umgebungsvariable hat Vorrang. Leere Werte bleiben ungesetzt.
 */
export function ladeEnvDatei(): void {
  let inhalt: string;
  try {
    inhalt = readFileSync(path.join(process.cwd(), '.env'), 'utf8');
  } catch {
    return;
  }
  for (const zeile of inhalt.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(zeile.trim());
    if (!m) continue;
    const [, name, roh] = m;
    if (process.env[name] !== undefined) continue;
    const wert = roh.trim().replace(/^["']|["']$/g, '');
    if (wert !== '') process.env[name] = wert;
  }
}
