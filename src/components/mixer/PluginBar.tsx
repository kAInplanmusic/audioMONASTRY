/** Leiste „Plugins“ am Pult: der DJ übernimmt laufende Plugins in den Main (Betreiber 2026-12-30). */
import React, { useSyncExternalStore } from 'react';
import { DESK_PLUGIN_LEVEL, DESK_SOURCES, isPluginTaken, type DeskPlugin, type DeskPlugins } from '../../core/mixer/deskInputs';
import { personLabel, useSessionPeople } from '../../core/session/sessionPeople';
import { pluginOwnerOf } from '../../core/session/pluginMode';
import { readPluginTransport } from '../../core/session/pluginTransport';
import { usePluginManager } from '../../context/PluginManagerContext';
import type { SourcePluginId } from '../../plugins/sourceChannels';
import { subscribeLocalPluginWrite, subscribePluginSettings } from '../../utils/pluginSettingsEvents';
import { AM_MODULE, AmHFader, amColor } from '../am/amUi';

const readStopped = (): string => DESK_SOURCES.filter((id) => !readPluginTransport(id).playing).join(',');
const watchStopped = (cb: () => void): (() => void) => {
  const off = DESK_SOURCES.flatMap((id) => [subscribeLocalPluginWrite(id, cb), subscribePluginSettings(id, cb)]);
  return () => { off.forEach((f) => f()); };
};

export function PluginBar({ plugins, modes, isHolder, onPatch, onPad }: {
  plugins: DeskPlugins; modes: Record<string, string>; isHolder: boolean;
  onPatch: (id: SourcePluginId, p: Partial<DeskPlugin>) => void; onPad: () => void;
}) {
  const { pluginLocks } = usePluginManager();
  const people = useSessionPeople();
  const stopped = useSyncExternalStore(watchStopped, readStopped).split(',');
  return (
    <section className="am-plugs" aria-label="Plugins im Main">
      <span className="am-lbl">Plugins</span>
      {DESK_SOURCES.map((id) => {
        const name = AM_MODULE[id]?.name ?? id, p = plugins[id];
        const on = (modes[id] || 'OFF') !== 'OFF', taken = isPluginTaken(id, p), inMain = on && taken;
        const owner = pluginOwnerOf(pluginLocks[id]);
        const who = !on ? 'aus' : owner ? personLabel(owner, people) : 'KI';
        return (
          <div key={id} className={`am-plug ${inMain ? 'am-on' : ''}`} style={{ ['--c' as string]: amColor(id) }} data-plugin={id}>
            <div className="am-plugh"><b>{name}</b><small>{who}{on && stopped.includes(id) ? ' · ■' : ''}</small></div>
            <button type="button" aria-pressed={inMain} disabled={!isHolder || !on} onClick={() => onPatch(id, { taken: !taken })}
              aria-label={`${name} ${inMain ? 'aus dem Main nehmen' : 'übernehmen'}`}
              title={!on ? `${name} ist aus` : inMain ? 'Läuft im Main. Tippen nimmt es heraus.' : 'In den Main nehmen, unabhängig von den Kanälen'}>
              {inMain ? 'Im Main' : 'Übernehmen'}
            </button>
            <div className="am-plugf">
              <AmHFader value={p.level} def={DESK_PLUGIN_LEVEL} label={`Pegel ${name}`} valueText={`${Math.round(p.level * 100)} %`} disabled={!isHolder} onChange={(level) => onPatch(id, { level })} />
              {id === 'drop' ? <button type="button" className="am-play" aria-label="Drop-Pad spielen" title="Freigegebenes Pad noch einmal spielen" disabled={!isHolder || !inMain} onClick={onPad}>▶</button> : null}
            </div>
          </div>
        );
      })}
    </section>
  );
}
