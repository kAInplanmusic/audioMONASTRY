/**
 * TODO 3.1: Clip-/Übersteuerungszähler je Backend-Main-Quelle für perforMONK.
 * Nur Zähler (keine Audiodaten), nur lokaler Anzeigezustand dieses Geräts; die
 * Werte bleiben über Wiederöffnungen einer Quelle hinweg kumuliert.
 */
export interface BackendMainClipCounter { getClipCount(): number; getOverCount(): number }
export interface BackendMainClipStat { id: string; clips: number; overs: number }

const live = new Map<string, Set<BackendMainClipCounter>>();
const base = new Map<string, { clips: number; overs: number }>();

/** Quelle anmelden; die Rückgabe meldet sie ab und übernimmt ihren Endstand. */
export function trackBackendMainClipSource(id: string, counter: BackendMainClipCounter): () => void {
  let set = live.get(id);
  if (!set) { set = new Set(); live.set(id, set); }
  set.add(counter);
  if (!base.has(id)) base.set(id, { clips: 0, overs: 0 });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const total = base.get(id)!;
    total.clips += counter.getClipCount();
    total.overs += counter.getOverCount();
    live.get(id)?.delete(counter);
  };
}

/** Kumulierte Zähler je Quelle (sortiert nach Quell-ID). */
export function backendMainClipStats(): BackendMainClipStat[] {
  return [...base.keys()].sort().map((id) => {
    let clips = base.get(id)!.clips, overs = base.get(id)!.overs;
    for (const c of live.get(id) ?? []) { clips += c.getClipCount(); overs += c.getOverCount(); }
    return { id, clips, overs };
  });
}

/** Nur für Tests. */
export function resetBackendMainClipStats(): void { live.clear(); base.clear(); }
