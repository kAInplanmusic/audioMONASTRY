import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { addVerifiedModule, sha256Integrity, verifyWorklet, WorkletIntegrityError } from '../src/core/audio/workletIntegrity';

const CODE = new TextEncoder().encode('registerProcessor("x", class extends AudioWorkletProcessor { process() { return true; } });');
const SUM = `sha256-${createHash('sha256').update(CODE).digest('base64')}`;
const okFetch = vi.fn(async () => new Response(CODE)) as unknown as typeof fetch;

describe('Worklet-Integrität', () => {
  it('rechnet dieselbe SRI-Summe wie Node (build-worklets.mjs)', async () => {
    expect(await sha256Integrity(CODE.buffer.slice(0) as ArrayBuffer)).toBe(SUM);
  });

  it('lädt bei passender Summe', async () => {
    const addModule = vi.fn(async () => {});
    await addVerifiedModule({ addModule } as unknown as AudioWorklet, '/worklets/x.js', { integrity: { 'x.js': SUM }, fetchImpl: okFetch });
    expect(addModule).toHaveBeenCalledWith('/worklets/x.js');
  });

  it('verweigert addModule bei abweichender Datei', async () => {
    const addModule = vi.fn(async () => {});
    const tampered = vi.fn(async () => new Response(new TextEncoder().encode('/* anders */'))) as unknown as typeof fetch;
    await expect(
      addVerifiedModule({ addModule } as unknown as AudioWorklet, '/worklets/x.js', { integrity: { 'x.js': SUM }, fetchImpl: tampered }),
    ).rejects.toBeInstanceOf(WorkletIntegrityError);
    expect(addModule).not.toHaveBeenCalled();
  });

  it('HTTP-Fehler bricht ab statt ungeprüft zu laden', async () => {
    const notFound = vi.fn(async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    await expect(verifyWorklet('/worklets/x.js', { integrity: { 'x.js': SUM }, fetchImpl: notFound })).rejects.toThrow(/HTTP 404/);
  });

  it('ohne eingebettete Summe (Dev/Test) wird nicht geprüft', async () => {
    const f = vi.fn() as unknown as typeof fetch;
    await verifyWorklet('/worklets/x.js', { integrity: {}, fetchImpl: f });
    expect(f).not.toHaveBeenCalled();
  });
});
