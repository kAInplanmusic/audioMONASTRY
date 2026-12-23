// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { keepAwake } from '../src/core/platform/audioWake';

const fake = (state: string) => { const c = { state, resume: vi.fn(async () => { c.state = 'running'; }) }; return c; };

it('weckt einen unterbrochenen Context bei Berührung und bei Rückkehr auf die Seite', () => {
  const ctx = fake('interrupted'); const off = keepAwake(ctx);
  window.dispatchEvent(new Event('touchend')); expect(ctx.resume).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event('click')); expect(ctx.resume).toHaveBeenCalledTimes(1);
  ctx.state = 'suspended'; document.dispatchEvent(new Event('visibilitychange')); expect(ctx.resume).toHaveBeenCalledTimes(2);
  off(); ctx.state = 'interrupted'; window.dispatchEvent(new Event('click')); expect(ctx.resume).toHaveBeenCalledTimes(2);
});

it('rührt einen geschlossenen Context nicht an', () => {
  const ctx = fake('closed'); keepAwake(ctx);
  window.dispatchEvent(new Event('click')); expect(ctx.resume).not.toHaveBeenCalled();
});
