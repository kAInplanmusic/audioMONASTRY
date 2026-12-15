/**
 * TODO 3.5: Gesamtlatenz „Plugin → Backend-Main“ je Quelle (Mandat 1.3: messen,
 * anzeigen, ausgleichen – nie verstecken).
 *
 * Zeitausrichtung im Mixer (geprüft, `server/backendMainMixer.ts`): Jedes Paket
 * trägt einen Frame-Zeitstempel; der Mixer legt es exakt an diese Stelle der
 * Main-Zeitachse. Der Sender zählt die Zeitstempel ab `ready.frame + 1 s`
 * (Main-Vorlauf) lückenlos hoch. Netzjitter verändert also nicht, WANN ein
 * Sample in Main erklingt, sondern nur, wie viel Vorlauf bei Ankunft übrig ist
 * (`leadByTrack`). Für die Latenz zählt der konstante Versatz zwischen dem
 * Erzeugen eines Samples und seinem Main-Frame; Jitter wird vom Vorlauf
 * geschluckt, solange der Rest > 0 bleibt (sonst: Paket abgewiesen = Lücke).
 *
 * Teile (Art):
 *  - Plugin-PDC (gemeldet): Verarbeitungslatenz der Kette bis zum Abgriff.
 *    Die acht V2-Quellen werden vor dem Monitorgraphen abgegriffen → 0.
 *  - Resampler (konfiguriert): 32 Quellframes Lookahead, nur bei Ratenwandlung.
 *  - Versatz Block→Main-Frame (gemessen, Client): Zeitstempel des ersten
 *    Samples minus geschätzter aktueller Server-Frame (ready-Frame + lokal
 *    verstrichene Zeit). Enthält Paketierung (≤ 10 ms), Netz und Wartezeit.
 *    Unsicherheit: ± Einweglaufzeit der ready-Nachricht und Uhrendrift.
 *  - Vorlauf-Rest bei Ankunft (gemessen, Server, Minimum je Block).
 *  - Paketierung + Netz (abgeleitet) = Versatz − Vorlauf-Rest.
 *  - Mixer-Block (konfiguriert): ein Block wird erst nach seinem letzten Sample
 *    gerendert.
 * Gesamt = PDC + Resampler + Versatz + Mixer-Block. Endet am Backend-Main-Render;
 * Ausgabe zur PA/zum Monitor, Gerätepuffer und Schall sind NICHT enthalten.
 */
export const BACKEND_MAIN_LEAD_MS = 1000;
export const BACKEND_MAIN_PACKET_MS = 10;
export const BACKEND_MAIN_RESAMPLER_LOOKAHEAD_FRAMES = 32;

export interface PublisherLatency { sampleRate: number; offsetFrames: number; resamplerDelayFrames: number; pluginLatencyFrames: number }
export type LatencyKind = 'gemeldet' | 'konfiguriert' | 'gemessen' | 'abgeleitet';
export interface LatencyPart { label: string; kind: LatencyKind; frames: number | null; ms: number | null; inTotal: boolean }
export interface BackendMainLatencyRow { id: string; sampleRate: number; totalFrames: number | null; totalMs: number | null; parts: LatencyPart[] }

const publishers = new Map<string, PublisherLatency>();
const leads = new Map<string, number>();
let serverBlockFrames: number | undefined;
let serverRate: number | undefined;

/** Client: Sender meldet seinen aktuellen Stand (überschreibt den vorigen). */
export function reportBackendMainPublisherLatency(id: string, value: PublisherLatency | null): void {
  if (!value) { publishers.delete(id); return; }
  if (![value.sampleRate, value.offsetFrames, value.resamplerDelayFrames, value.pluginLatencyFrames].every(Number.isFinite) || value.sampleRate <= 0) return;
  publishers.set(id, { ...value });
}

/** Client: Chunk-Metadaten des Main-Transports (nur Sessionmitglieder erhalten sie). */
export function recordBackendMainLeads(meta: unknown): void {
  const m = meta as { leadByTrack?: unknown; frames?: unknown; sampleRate?: unknown } | null;
  if (!m || typeof m !== 'object') return;
  if (typeof m.frames === 'number' && Number.isSafeInteger(m.frames) && m.frames > 0) serverBlockFrames = m.frames;
  if (typeof m.sampleRate === 'number' && m.sampleRate > 0) serverRate = m.sampleRate;
  if (!m.leadByTrack || typeof m.leadByTrack !== 'object') return;
  for (const [id, raw] of Object.entries(m.leadByTrack as Record<string, unknown>)) {
    if (typeof raw === 'number' && Number.isFinite(raw)) leads.set(id.slice(0, 64), raw);
  }
}

/** Server: Minimum je Spur → schlankes JSON (Ganzzahlen, Frames bei Main-Rate). */
export function encodeLeadByTrack(map: ReadonlyMap<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, n] of map) if (Number.isFinite(n)) out[id.slice(0, 64)] = Math.round(n);
  return out;
}

const ms = (frames: number | null, rate: number) => (frames === null ? null : frames * 1000 / rate);

/** Reine Zusammensetzung; `null` = nicht gemessen (nie als 0 anzeigen). */
export function composeBackendMainLatency(id: string, publisher: PublisherLatency | undefined, leadFrames: number | undefined, blockFrames: number | undefined, mainRate: number | undefined): BackendMainLatencyRow {
  const rate = publisher?.sampleRate ?? mainRate ?? 96000;
  const pdc = publisher ? publisher.pluginLatencyFrames : null;
  const resampler = publisher ? publisher.resamplerDelayFrames : null;
  const offset = publisher ? publisher.offsetFrames : null;
  const lead = leadFrames ?? null;
  const block = blockFrames ?? null;
  const transit = offset !== null && lead !== null ? offset - lead : null;
  const parts: LatencyPart[] = [
    { label: 'Plugin-PDC', kind: 'gemeldet', frames: pdc, ms: ms(pdc, rate), inTotal: true },
    { label: 'Resampler', kind: 'konfiguriert', frames: resampler, ms: ms(resampler, rate), inTotal: true },
    { label: 'Versatz bis Main-Frame', kind: 'gemessen', frames: offset, ms: ms(offset, rate), inTotal: true },
    { label: '  davon Paketierung+Netz', kind: 'abgeleitet', frames: transit, ms: ms(transit, rate), inTotal: false },
    { label: '  davon Vorlauf-Rest', kind: 'gemessen', frames: lead, ms: ms(lead, rate), inTotal: false },
    { label: 'Mixer-Block', kind: 'konfiguriert', frames: block, ms: ms(block, rate), inTotal: true },
  ];
  const summed = parts.filter(p => p.inTotal);
  const totalFrames = summed.every(p => p.frames !== null) ? summed.reduce((s, p) => s + (p.frames as number), 0) : null;
  return { id, sampleRate: rate, totalFrames, totalMs: ms(totalFrames, rate), parts };
}

/** Alle bekannten Quellen (eigene Sender und/oder Serverwerte), sortiert. */
export function backendMainLatencyRows(): BackendMainLatencyRow[] {
  const ids = new Set([...publishers.keys(), ...leads.keys()]);
  return [...ids].sort().map(id => composeBackendMainLatency(id, publishers.get(id), leads.get(id), serverBlockFrames, serverRate));
}

/** Nur für Tests. */
export function resetBackendMainLatency(): void { publishers.clear(); leads.clear(); serverBlockFrames = undefined; serverRate = undefined; }
