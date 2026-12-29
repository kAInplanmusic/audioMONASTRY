import { useCallback, useEffect, useState } from 'react';
import { subscribeLocalPluginWrite } from '../utils/pluginSettingsEvents';
import { audioEngine } from '../utils/audioEngine';
import { normalizeSyntiSection, readSyntiSection, writeSyntiSection, type SyntiSectionId, type SyntiSections } from '../utils/syntiSession';
import { useLivePluginSettings } from './useLivePluginSettings';

/**
 * Ein Bereich des syntisamplerMONK: gelesen wird immer der Session-Stand
 * (eigene Änderungen, Undo/Redo, Automation, anderer Halter), geändert wird er
 * direkt dort. Die Oberfläche hat keinen eigenen Stand.
 */
export function useSyntiSection<K extends SyntiSectionId>(id: K): [SyntiSections[K], (change: (current: SyntiSections[K]) => SyntiSections[K]) => void] {
  const [value, setValue] = useState(() => readSyntiSection(id));
  useLivePluginSettings<Record<string, unknown>>('syntisampler', (raw) => setValue(normalizeSyntiSection[id](raw)), { section: id });
  useEffect(() => subscribeLocalPluginWrite('syntisampler', () => setValue(readSyntiSection(id))), [id]);
  const change = useCallback((fn: (current: SyntiSections[K]) => SyntiSections[K]) => writeSyntiSection(id, fn(readSyntiSection(id))), [id]);
  return [value, change];
}

/** Laufender Schritt eines Musters mit `count` Schritten; -1 = steht. */
export function useSyntiStep(count: number): number {
  const [abs, setAbs] = useState(-1);
  useEffect(() => audioEngine.synti.onStep(setAbs), []);
  return abs < 0 ? -1 : abs % count;
}
