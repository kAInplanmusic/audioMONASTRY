import { describe, expect, it } from 'vitest';
import {
  applyWatchdogEvent,
  canResetWatchdog,
  watchdogChannelOf,
  watchdogPluginNotice,
  watchdogPluginOf,
} from '../src/core/audio/live/watchdogNotice';

describe('Watchdog-Kanal → Plugin (TODO K1)', () => {
  it('ordnet alle acht V2-Quellen dem R10-Vertrag zu', () => {
    expect(watchdogPluginOf('channel1')).toBe('drop');
    expect(watchdogPluginOf('channel2')).toBe('song');
    expect(watchdogPluginOf('channel3')).toBe('drumsampler');
    expect(watchdogPluginOf('channel4')).toBe('syntisampler');
    expect(watchdogPluginOf('channel5')).toBe('instru');
    expect(watchdogPluginOf('channel6')).toBe('voice');
    expect(watchdogPluginOf('channel7')).toBe('sound');
    expect(watchdogPluginOf('channel8')).toBe('stem');
    expect(watchdogPluginOf('channel17')).toBeNull();
    expect(watchdogChannelOf('drop')).toBe('channel1');
    expect(watchdogChannelOf('eq')).toBe('eq'); // K1: Master-Insert mit eigener Watchdog-ID
    expect(watchdogChannelOf('biblio')).toBeNull();
  });

  it('ein stummgeschalteter Titelkanal gehört zu mixerMONK und lässt sich dort zurücksetzen', () => {
    expect(watchdogPluginOf('channel11')).toBe('mixer');
    expect(watchdogPluginNotice('channel11', 'clip')).toBe('mixerMONK Kanal 3: Übersteuerung – stummgeschaltet');
    expect(watchdogChannelOf('mixer', {})).toBeNull();
    expect(watchdogChannelOf('mixer', { channel4: { state: 'clip' }, channel11: { state: 'clip' } } as never)).toBe('channel11');
  });

  it('Meldung nennt das Plugin', () => {
    expect(watchdogPluginNotice('channel1', 'clip')).toBe('dropMONK: Übersteuerung – stummgeschaltet');
    expect(watchdogPluginNotice('channel8', 'nan')).toBe('stemMONK: ungültige Werte (NaN/Inf) – stummgeschaltet');
  });
});

describe('Watchdog-Reset (TODO K1)', () => {
  const deps = (owner: string | null, delegated = false) => ({
    lockOwner: (id: string) => (id === 'drop' ? owner : null),
    delegationValid: (id: string) => delegated && id === 'drop',
  });

  it('nur der Halter oder eine gültige Delegation darf zurücksetzen', () => {
    expect(canResetWatchdog('channel1', 'alice', deps('alice'))).toBe(true);
    expect(canResetWatchdog('channel1', 'bob', deps('alice'))).toBe(false);
    expect(canResetWatchdog('channel1', 'bob', deps(null))).toBe(false);
    expect(canResetWatchdog('channel1', 'bob', deps(null, true))).toBe(true);
    expect(canResetWatchdog('channel2', 'alice', deps('alice'))).toBe(false);
    expect(canResetWatchdog('channel9', 'alice', deps('alice'))).toBe(false);
    expect(canResetWatchdog('channel1', '', deps(''))).toBe(false);
  });

  it('Auslösung setzt Zustand, Reset-Broadcast löscht ihn', () => {
    let s = applyWatchdogEvent({}, 'trip', { channel: 'channel1', reason: 'clip', senderUserId: 'alice', ts: 1 });
    s = applyWatchdogEvent(s, 'trip', { channel: 'channel3', reason: 'nan', senderUserId: 'bob', ts: 2 });
    expect(s.channel1?.reason).toBe('clip');
    expect(applyWatchdogEvent(s, 'trip', { channel: 'channelX', reason: 'clip' })).toBe(s);
    s = applyWatchdogEvent(s, 'reset', { channel: 'channel1', senderUserId: 'alice' });
    expect(s.channel1).toBeUndefined();
    expect(s.channel3?.reason).toBe('nan');
    expect(applyWatchdogEvent(s, 'reset', { channel: 'channel1' })).toBe(s);
  });
});
