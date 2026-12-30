// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  __setAiRoleStatusForTest, aiFunctionAvailability, deriveAiRoleState, type FleetStatusSnapshot,
} from '../src/core/ai/aiRoleStatus';
import { AiRoleBadge, useAiFunctionAvailability } from '../src/hooks/useAiRoleStatus';

afterEach(() => { cleanup(); __setAiRoleStatusForTest(null); });

const pods = (state: string, extra: Record<string, unknown> = {}): FleetStatusSnapshot => ({
  aiMode: 'on-no-visuals',
  podStartTriggers: { mode: 'pods', pods: [{ pod: 'voice', state, ...extra }, { pod: 'music', state: 'ready' }] },
  podHealth: { roles: {} },
  roleRouting: { voice: { effective: 'vast' }, music: { effective: 'vast' } },
});

describe('TODO 3.5 Rollenzustand', () => {
  it('leitet bereit / startet / bei Bedarf / aus / Simulation / aus Rotation ab', () => {
    expect(deriveAiRoleState(null, 'voice').state).toBe('unknown');
    expect(deriveAiRoleState(pods('ready'), 'voice').state).toBe('ready');
    expect(deriveAiRoleState(pods('starting'), 'voice').state).toBe('starting');
    expect(deriveAiRoleState(pods('off'), 'voice').state).toBe('standby');
    expect(deriveAiRoleState(pods('failed', { error: 'boom' }), 'voice')).toMatchObject({ state: 'off', reason: expect.stringMatching(/boom/) });
    expect(deriveAiRoleState({ ...pods('ready'), aiMode: 'off' }, 'voice').state).toBe('off');
    expect(deriveAiRoleState({ ...pods('ready'), aiMode: 'pseudo-gpu' }, 'voice').state).toBe('sim');
    expect(deriveAiRoleState({ ...pods('ready'), roleRouting: { voice: { effective: 'sim' } } }, 'voice').state).toBe('sim');
    expect(deriveAiRoleState({ ...pods('ready'), roleRouting: { voice: { effective: 'off' } } }, 'voice').label).toBe('aus');
    const rot = deriveAiRoleState({ ...pods('ready'), podHealth: { roles: { voice: { inRotation: false, lastError: 'HTTP 503' } } } }, 'voice');
    expect(rot).toMatchObject({ state: 'outOfRotation', label: 'aus Rotation' });
    expect(rot.reason).toMatch(/HTTP 503/);
  });

  it('deaktiviert nur bei off / aus Rotation / Simulation', () => {
    expect(aiFunctionAvailability(pods('ready'), 'voice').disabled).toBe(false);
    expect(aiFunctionAvailability(pods('starting'), 'voice').disabled).toBe(false);
    expect(aiFunctionAvailability(null, 'voice').disabled).toBe(false);
    const off = aiFunctionAvailability({ ...pods('ready'), roleRouting: { voice: { effective: 'off' } } }, 'sound');
    expect(off.disabled).toBe(true);
    expect(off.reason).toMatch(/Routing-Schalter/);
    expect(aiFunctionAvailability({ ...pods('ready'), roleRouting: { voice: { effective: 'off' } } }, 'song').disabled).toBe(false);
  });

  it('Button aus gemeinsamem Store wird mit Begründung deaktiviert', () => {
    function Probe() {
      const a = useAiFunctionAvailability('voice');
      return (<div><button type="button" disabled={a.disabled} title={a.reason ?? undefined}>GEN</button><AiRoleBadge availability={a} /></div>);
    }
    __setAiRoleStatusForTest(pods('ready'), async () => null);
    render(<Probe />);
    expect((screen.getByText('GEN') as HTMLButtonElement).disabled).toBe(false);
    act(() => { __setAiRoleStatusForTest({ ...pods('ready'), podHealth: { roles: { voice: { inRotation: false } } } }); });
    const btn = screen.getByText('GEN') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/aus der Rotation/);
    expect(screen.getByRole('status').textContent).toMatch(/KI offline/);
  });

  it('zeigt vom langen Sperrgrund nur den Anfang, der volle Text steht im Tooltip', () => {
    const reason = 'Start der Rolle music gesperrt (Budget): Preis für Pod brain fehlt; Preis für Pod ears fehlt (VAST_POD_EUR_PER_HOUR_BRAIN) – ohne Preis startet kein Pod (fail-closed).';
    render(<AiRoleBadge availability={{ disabled: true, reason, roles: [] } as never} />);
    const badge = screen.getByRole('status');
    expect(badge.textContent).toBe('KI offline – Start der Rolle music gesperrt (Budget)');
    expect(badge.title).toBe(reason);
  });
});
