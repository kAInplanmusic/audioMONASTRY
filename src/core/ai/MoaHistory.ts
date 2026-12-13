/**
 * audioMONASTRY · Zentrale MOA-Historie
 * =====================================
 * Sammelt alle MOA/MCP-Läufe (pluginübergreifend) für Session + UI.
 * DCT-106: Persistenz über IndexedDB (großer State), Schreibzugriffe
 * fire-and-forget – der Audio-Pfad wartet niemals darauf.
 */
import { largeGetJson, largeSetJson } from '../../utils/indexedDB';

export interface MoaHistoryEntry {
  pluginId: string;
  task: string;
  provider: string;
  results: string[];
  at: number;
}

const STORAGE_KEY = 'moa-history';
const MAX_ENTRIES = 20;

export class MoaHistoryStore {
  private entries: MoaHistoryEntry[] = [];
  private listeners = new Set<() => void>();

  constructor() {
    // Async-Load; UI subscribed und rendert nach dem Laden.
    // Erst NACH der Modul-Initialisierung lesen: `moaHistory` entsteht beim
    // Laden dieses Moduls. Im Produktions-Bundle liegen MoaHistory (ai-core)
    // und storage.ts (audio-core) in Chunks, die sich gegenseitig importieren.
    // Ein sofortiger Zugriff traf storage.ts vor seiner Initialisierung
    // (live 2026-12-13: „Cannot access 'Ua' before initialization“).
    void Promise.resolve()
      .then(() => largeGetJson<MoaHistoryEntry[]>(STORAGE_KEY))
      .then((loaded) => {
        if (loaded && Array.isArray(loaded)) {
          this.entries = loaded.slice(-MAX_ENTRIES);
          this.listeners.forEach((cb) => cb());
        }
      })
      .catch(() => {
        // Verlauf ist reine Anzeige; ohne geladenen Stand bleibt er leer.
      });
  }

  add(entry: MoaHistoryEntry): void {
    this.entries = [...this.entries, entry].slice(-MAX_ENTRIES);
    void largeSetJson(STORAGE_KEY, this.entries);
    this.listeners.forEach((cb) => cb());
  }

  list(pluginId?: string): MoaHistoryEntry[] {
    const all = [...this.entries].reverse();
    return pluginId ? all.filter((e) => e.pluginId === pluginId) : all;
  }

  clear(): void {
    this.entries = [];
    void largeSetJson(STORAGE_KEY, this.entries);
    this.listeners.forEach((cb) => cb());
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

export const moaHistory = new MoaHistoryStore();
