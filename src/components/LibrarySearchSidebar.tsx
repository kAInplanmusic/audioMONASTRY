/**
 * biblioMONK · LibrarySearchSidebar
 * =================================
 * Linke Spalte des LibraryTerminal: Suche + Ordner-Navigation.
 * Aus LibraryTerminal extrahiert, damit die Hauptkomponente kleiner bleibt.
 */
import React from 'react';
import { AmCard } from './am/amUi';
import { SemanticSampleSearch } from './SemanticSampleSearch';
import type { AudioSample } from '../data/samples';

export type FolderId = 'all' | 'favorites' | 'bass' | 'mids' | 'highs' | 'music';

const FOLDERS: { id: FolderId; label: string }[] = [
  { id: 'favorites', label: 'Favoriten' },
  { id: 'all', label: 'Alle Samples' },
  { id: 'bass', label: 'Bass' },
  { id: 'mids', label: 'Mids' },
  { id: 'highs', label: 'Highs' },
  { id: 'music', label: 'Musik' },
];

interface Props {
  query: string;
  onQueryChange: (q: string) => void;
  folder: FolderId;
  onFolderChange: (id: FolderId) => void;
  counts: Record<FolderId, number>;
  onSelectSample: (sample: AudioSample) => void;
}

export function LibrarySearchSidebar({
  query,
  onQueryChange,
  folder,
  onFolderChange,
  counts,
  onSelectSample,
}: Props) {
  return (
    <AmCard title="Suche" style={{ width: 200 }}>
      <input
        type="text"
        className="am-libq"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder="Suche Samples & Musik…"
        aria-label="Bibliothek durchsuchen"
      />
      <SemanticSampleSearch onSelect={onSelectSample} />
      <div className="am-list" role="group" aria-label="Ordner">
        {FOLDERS.map((f) => (
          <button
            type="button"
            key={f.id}
            className={folder === f.id ? 'am-on' : ''}
            aria-pressed={folder === f.id}
            onClick={() => onFolderChange(f.id)}
          >
            <span>{f.label}</span><i>{counts[f.id]}</i>
          </button>
        ))}
      </div>
    </AmCard>
  );
}
