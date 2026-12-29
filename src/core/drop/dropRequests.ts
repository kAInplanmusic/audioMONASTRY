/**
 * Befehle an dropMONK (Adapter, Sprache, aiMONK). Das offene dropMONK macht daraus Vorschläge
 * für den DJ – kein Befehl spielt selbst etwas auf Main.
 */
export type DropRequest =
  /** Neue Vorschläge; `query` sucht eine passende Spur in der Bibliothek. */
  | { kind: 'auto'; query?: string }
  /** Ein bestimmtes Stück aus der Bibliothek als Pad-Drop. */
  | { kind: 'audio'; url: string; name?: string };
export interface DropRequestResult { ok: boolean; proposed?: number; reason?: string }
type Handler = (request: DropRequest) => Promise<DropRequestResult>;

let handler: Handler | null = null;
export function onDropRequest(fn: Handler): () => void {
  handler = fn;
  return () => { if (handler === fn) handler = null; };
}
export const requestDrop = (request: DropRequest): Promise<DropRequestResult> =>
  (handler ? handler(request) : Promise.resolve({ ok: false, reason: 'dropMONK ist nicht eingeschaltet' }));
