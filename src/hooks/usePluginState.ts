import { useMemo } from 'react';
import type { PluginState } from '../plugins/types';
import { usePluginManager } from '../context/PluginManagerContext';
import { useModuleState } from '../context/ModuleStateContext';

/**
 * Zustand und Lock eines Plugins aus dem globalen Kontext (nur lesen).
 * Geschaltet wird ausschließlich am Rack (`selectMode` in App.tsx).
 */
export const usePluginState = (pluginId: string, initialState: PluginState = 'OFF') => {
  const { moduleStates } = useModuleState();
  const { pluginLocks } = usePluginManager();
  const lockStatus = useMemo(
    () => pluginLocks[pluginId] || { lockedBy: null, timestamp: 0, active: false },
    [pluginLocks, pluginId],
  );
  return { state: moduleStates[pluginId] ?? initialState, lockStatus };
};
