import { useEffect, useState } from 'react';
import { moaHistory, type MoaHistoryEntry } from '../core/ai/MoaHistory';
import { friendlyAiError } from '../utils/friendlyAiError';

/** Letzte KI-Läufe aller Plugins, zugeklappt im aiMONK. Ohne Einträge unsichtbar. */
export function MoaHistoryPanel() {
  const [entries, setEntries] = useState<MoaHistoryEntry[]>(() => moaHistory.list());
  useEffect(() => moaHistory.subscribe(() => setEntries(moaHistory.list())), []);
  if (entries.length === 0) return null;
  return (
    <details className="am-aihist">
      <summary>KI-Verlauf ({entries.length})</summary>
      <ul>
        {entries.slice(0, 10).map((e, i) => (
          <li key={`${e.at}-${i}`}>
            <b>{e.pluginId}MONK</b> · {e.provider === 'error' ? friendlyAiError(e.results.join(' / ')) : `${e.task.slice(0, 60)} · ${e.results.join(' / ').slice(0, 140)}`}
          </li>
        ))}
      </ul>
      <button type="button" className="am-btn" onClick={() => moaHistory.clear()}>Verlauf leeren</button>
    </details>
  );
}
