import { describe, expect, it, vi } from 'vitest';
import { createSessionRuntime } from '../server/sessionRuntime';
import { MoaAgent, type MoaPlan } from '../src/core/ai/MoaAgent';
const plan: MoaPlan = { task: 'effect', provider: 'fixture', raw: '', createdAt: 0,
  steps: [1, 2].map(i => ({ pluginId: 'effect', command: `gain(${i})`, prompt: '' })) };
async function setup() {
  const runtime = createSessionRuntime();
  await runtime.acquirePluginLock('effect', 'human-a');
  const record = runtime.delegations.start('effect', 'human-a');
  const execute = vi.fn(async () => ({ handled: true, pluginId: 'effect' }));
  const agent = new MoaAgent(async () => ({ provider: 'vast-local', text: '[]', latencyMs: 0 }), { execute, executePluginCommand: execute });
  const options = { authorizeStep: () => runtime.delegations.valid(record, 'human-a', 'effect') };
  return { runtime, record, execute, agent, options };
}
describe('server-attested revocable plugin delegation, separate from human locks', () => {
  it('releases the human lock and revokes AI when another human takes it', async () => {
    const f = await setup();
    expect(await f.runtime.resolveLockOwner('effect')).toBeNull();
    expect(f.runtime.delegations.valid(f.record, 'human-a', 'effect')).toBe(true);
    await f.runtime.acquirePluginLock('effect', 'human-b');
    await f.agent.executePlanGated(plan, 'human-a', () => true, f.options);
    expect(f.execute).not.toHaveBeenCalled(); expect(f.runtime.delegations.get('effect')).toBeNull();
  });
  it.each(['OFF', 'PRO'])('stops before the next step when the delegator changes mode to %s', async state => {
    const f = await setup();
    await f.agent.executePlanGated(plan, 'human-a', () => true, { ...f.options, onStep: () => {
      f.runtime.session.applyEvent({ id: 'mode-change', type: 'plugin-state', senderUserId: 'human-a', pluginId: 'effect', state: state as 'OFF' | 'PRO' });
    } });
    expect(f.execute).toHaveBeenCalledOnce(); expect(f.runtime.delegations.get('effect')).toBeNull();
  });
  it('cooperatively finishes the already-started action but never starts another after revocation', async () => {
    const f = await setup(); let finish!: () => void;
    f.execute.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ handled: true, pluginId: 'effect' }); }));
    const run = f.agent.executePlanGated(plan, 'human-a', () => true, f.options);
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
    f.runtime.delegations.revoke('effect'); finish(); const result = await run;
    expect(f.execute).toHaveBeenCalledOnce(); expect(result.results).toHaveLength(1); expect(result.cancelled).toBe(true);
  });
  it('executes no step without the current canonical generation, actor and lease', async () => {
    const f = await setup();
    for (const proof of [null, { ...f.record, generationId: '' }, { ...f.record, generationId: 'stale' }, { ...f.record, pluginId: 'mixer' }]) {
      await f.agent.executePlanGated(plan, 'human-a', () => true, { authorizeStep: () => f.runtime.delegations.valid(proof, 'human-a', 'effect') });
    }
    expect(f.runtime.delegations.valid(f.record, 'human-b', 'effect')).toBe(false);
    expect(f.runtime.delegations.valid(f.record, 'human-a', 'effect', f.record.expiresAt)).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
  });
  it('rejects aiMONK/mixer and noncanonical targets as delegation receivers', async () => {
    const f = await setup();
    for (const id of ['ai', 'mixer', 'sampler', 'eq', 'dsp']) expect(() => f.runtime.delegations.start(id, 'human-a')).toThrow();
  });
});

// R16 §P4: the operator decoupled masterMONK from the mixerMONK holder. The master
// delegation now follows its own holder, survives a mixer handover, and the mixer
// invariant itself (delegation only by the mixer holder) is unchanged.
it('master delegation follows its own holder and survives a mixer transfer', async () => {
  const runtime = createSessionRuntime();
  await runtime.acquirePluginLock('mixer', 'human-a');
  await runtime.acquirePluginLock('master', 'human-b');
  const record = runtime.delegations.start('master', 'human-b');
  expect(runtime.delegations.valid(record, 'human-b', 'master')).toBe(true);
  await runtime.transferPluginLock('mixer', 'human-a', 'human-c');
  expect(runtime.delegations.get('master')).not.toBeNull();
  expect(runtime.delegations.valid(record, 'human-b', 'master')).toBe(true);
  // the mixer keeps its own main-out requirement
  expect(() => runtime.delegations.start('mixer', 'human-b')).toThrow();
});

it('rechecks actor/generation synchronously after asynchronous attestation returns, before dispatch', async () => {
  const f = await setup();
  const result = await f.agent.executePlanGated(plan, 'human-a', () => true, {
    authorizeStep: async () => {
      // Positive attestation was true when read, but its return yields once more.
      queueMicrotask(() => f.runtime.delegations.revoke('effect', 'between-attestation-and-dispatch'));
      return true;
    },
    isCurrentStep: step => f.runtime.delegations.valid(f.record, 'human-a', step.pluginId),
  });
  expect(result.cancelled).toBe(true);
  expect(f.execute).not.toHaveBeenCalled();
});
