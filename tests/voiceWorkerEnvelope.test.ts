import { describe, expect, it } from 'vitest';
import { audioBufferFromWorkerResult } from '../server/routes/voiceRoutes';

const audioBase64 = Buffer.from('RIFF-test').toString('base64');

describe('Worker-Antwort der Voice-/Song-/Sound-Routen', () => {
  it('liest das Audio aus der echten Pod-Hülle {status, result}', () => {
    const envelope = { status: 'success', task: 'tts', model: 'qwen3-tts-17b', result: { audioBase64, sampleRate: 24000 }, durationMs: 5 };
    expect(audioBufferFromWorkerResult(envelope, 'tts').toString()).toBe('RIFF-test');
  });

  it('liest weiter das nackte Ergebnis', () => {
    expect(audioBufferFromWorkerResult({ audioBase64 }, 'tts').toString()).toBe('RIFF-test');
    expect(audioBufferFromWorkerResult({ audio: audioBase64 }, 'tts').toString()).toBe('RIFF-test');
  });

  it('meldet eine Antwort ohne Audio als Fehler', () => {
    expect(() => audioBufferFromWorkerResult({ status: 'success', result: {} }, 'tts')).toThrow(/ohne audioBase64/);
  });
});
