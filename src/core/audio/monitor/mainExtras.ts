/**
 * Fremder Anteil am Main dieses Geräts (nur Abhören, Mitschnitt und Mithörer – nie die PA).
 *
 * Seit 2026-12-30 rechnet jedes Gerät nur seine eigenen Quellen. Was zum ganzen Main fehlt,
 * kommt als Ton von den anderen: beim DJ die übernommenen Plugins der Halter, bei allen
 * anderen der Main vom DJ. Jeder Abgriff des reinen Main bekommt diese Anteile dazu;
 * `except` lässt den Anteil einer Person weg, damit sie sich nicht selbst verspätet hört.
 */
export class MainExtras {
  private readonly sources = new Map<string, AudioNode>();
  private readonly taps = new Map<AudioNode, string>();

  setSource(id: string, node: AudioNode | null): void {
    const old = this.sources.get(id);
    if (old === node) return;
    if (old) { this.sources.delete(id); for (const tap of this.taps.keys()) unlink(old, tap); }
    if (!node) return;
    this.sources.set(id, node);
    for (const [tap, except] of this.taps) if (except !== id) link(node, tap);
  }

  addTap(tap: AudioNode, except = ''): void {
    if (this.taps.has(tap)) return;
    this.taps.set(tap, except);
    for (const [id, node] of this.sources) if (except !== id) link(node, tap);
  }

  /** Neuer Tonprozessor: jeder Abgriff bekommt den reinen Main dieses Geräts (Ausgang 2) wieder. */
  reattach(node: AudioNode): void {
    for (const tap of this.taps.keys()) {
      try { node.connect(tap, 2); } catch { /* Abgriff eines alten Audio-Kontexts */ }
    }
  }

  removeTap(tap: AudioNode): void {
    if (!this.taps.delete(tap)) return;
    for (const node of this.sources.values()) unlink(node, tap);
  }
}

function link(from: AudioNode, to: AudioNode): void {
  try { from.connect(to); } catch (e) { console.warn('[main-extras] nicht verbunden:', e); }
}
function unlink(from: AudioNode, to: AudioNode): void {
  try { from.disconnect(to); } catch { /* bereits getrennt */ }
}
