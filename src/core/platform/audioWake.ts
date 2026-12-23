/**
 * Angehaltenen Ton wieder aufwecken.
 *
 * iOS hält einen AudioContext bei App-Wechsel, Sperre, Anruf, Siri oder Mikrofonstart an (`interrupted` bzw.
 * `suspended`) und startet ihn oft nicht von selbst wieder. Deshalb wird bei jeder Rückkehr auf die Seite und bei
 * jeder Berührung nachgesehen. Startet nie einen Transport – nur die Tonausgabe selbst.
 */
type WakeableContext = { state: string; resume(): Promise<void> };
const contexts = new Set<WakeableContext>();
let installed = false;

export function wakeAudio(): void {
  for (const ctx of contexts) {
    if (ctx.state === 'closed') { contexts.delete(ctx); continue; }
    if (ctx.state === 'running') continue;
    try { void ctx.resume().catch(() => { /* ohne Geste abgelehnt: nächste Berührung versucht es erneut */ }); } catch { /* geschlossen */ }
  }
}

function install(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return;
  installed = true;
  // `touchend`/`click` gelten in Safari als Geste, `pointerdown`/`touchstart` nicht.
  for (const name of ['touchend', 'click', 'keydown'] as const) window.addEventListener(name, wakeAudio, { capture: true, passive: true });
  window.addEventListener('pageshow', wakeAudio);
  window.addEventListener('focus', wakeAudio);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wakeAudio(); });
}

/** Meldet einen Context an; der Rückgabewert meldet ihn wieder ab. */
export function keepAwake(ctx: WakeableContext | null | undefined): () => void {
  if (!ctx || typeof ctx.resume !== 'function') return () => {};
  install();
  contexts.add(ctx);
  return () => { contexts.delete(ctx); };
}
