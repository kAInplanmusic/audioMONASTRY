import { useEffect, useState, useSyncExternalStore } from 'react';
import { usePluginState } from './usePluginState';
import { mainProcessorActive } from '../core/audio/monitorSendState';
import { masterEqOverrides } from '../core/dsp/masterSuiteSettings';
import { readPluginSettings } from '../utils/pluginSettings';
import { subscribeLocalPluginWrite, subscribePluginSettings } from '../utils/pluginSettingsEvents';
import { webRTCManager } from '../utils/WebRTCManager';

const readSuite = (): unknown => readPluginSettings('master', { section: 'suite' });

/** Ist eqMONK gerade durch den 15-Band-EQ von masterMONK umgangen? Gleiche Regel wie Main und Monitor, nur Anzeige. */
export function useMasterEqOverride(): boolean {
  const { state, lockStatus } = usePluginState('master');
  const grants = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  const [suite, setSuite] = useState<unknown>(readSuite);
  useEffect(() => {
    const refresh = () => setSuite(readSuite());
    const off = subscribePluginSettings('master', refresh), offLocal = subscribeLocalPluginWrite('master', refresh);
    return () => { off(); offLocal(); };
  }, []);
  const owner = lockStatus.active ? lockStatus.lockedBy ?? null : null;
  // Der Ablauf einer Delegation kommt als Serverereignis (`subscribeDelegations`) an.
  const delegated = state === 'AUTO_AI' && !owner && Boolean(grants.master);
  return masterEqOverrides(mainProcessorActive('master', state, owner, delegated), suite);
}
