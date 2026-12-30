import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { DESK_SOURCES, deskPluginGain, deskPlugins, isPluginTaken, type DeskPlugins } from '../core/mixer/deskInputs';
import { readPluginTransport } from '../core/session/pluginTransport';
import { SOURCE_CHANNEL } from '../plugins/sourceChannels';
import type { TrackType } from '../types';
import { audioEngine } from '../utils/audioEngine';
import { readPluginSettings } from '../utils/pluginSettings';
import { subscribeLocalPluginWrite, subscribePluginSettings } from '../utils/pluginSettingsEvents';

/** Übernahme, Pegel und ▶/■ aller Quellen als stabiler Text (für `useSyncExternalStore`). */
const read = (): string => JSON.stringify([
  deskPlugins(readPluginSettings<{ desk?: unknown }>('mixer')?.desk),
  DESK_SOURCES.map((id) => readPluginTransport(id).playing),
]);
const watch = (cb: () => void): (() => void) => {
  const off = ['mixer', ...DESK_SOURCES].flatMap((id) => [subscribeLocalPluginWrite(id, cb), subscribePluginSettings(id, cb)]);
  return () => { off.forEach((f) => f()); };
};

/**
 * Anteil der eigenen Plugins am Main dieses Geräts (Betreiber 2026-12-30): übernommen = im Main,
 * mit dem Pegel des DJ und unabhängig vom restlichen Pult. Fremde Plugins rechnet dieses Gerät
 * nicht; ihr Ton kommt vom Gerät des Halters. Rückgabe: eigene Leitungen, die nicht im Main sind.
 */
export function usePluginMix(own: readonly TrackType[], mainHolder: boolean): TrackType[] {
  const state = useSyncExternalStore(watch, read);
  const ownKey = [...own].sort().join(',');
  const outside = useMemo(() => {
    const [plugins, playing] = JSON.parse(state) as [DeskPlugins, boolean[]];
    const mine = new Set(ownKey.split(','));
    return { plugins, playing, mine, tracks: DESK_SOURCES.filter((id) => mine.has(SOURCE_CHANNEL[id]) && !isPluginTaken(id, plugins[id])).map((id): TrackType => SOURCE_CHANNEL[id]) };
  }, [state, ownKey]);
  useEffect(() => {
    const { plugins, playing, mine } = outside;
    audioEngine.setOwnSources(DESK_SOURCES.map((id) => SOURCE_CHANNEL[id]).filter((t) => mine.has(t)));
    DESK_SOURCES.forEach((id, i) => {
      // Drops spielt immer das Pult des DJ, egal wer dropMONK hält.
      const here = id === 'drop' ? mainHolder : mine.has(SOURCE_CHANNEL[id]);
      audioEngine.setChannelGain(SOURCE_CHANNEL[id], here ? deskPluginGain(plugins, id, !playing[i]) : 0);
    });
  }, [outside, mainHolder]);
  return outside.tracks;
}
