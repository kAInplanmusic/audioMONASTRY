/**
 * Miete 2026-12-26: das Executor-Modell schrieb Variablennamen statt Werten ("speak(text)", "generate(prompt: …)").
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DawExecutor, EXECUTOR_PROMPT_EXAMPLES, EXECUTOR_PROMPT_LIMIT, validateExecutorOutput } from '../src/core/ai/dawExecutor';
import { EXECUTOR_EVAL_SET } from '../src/core/ai/orchestrator/executorEvalSet';

const one = (pluginId: string, command: string) => validateExecutorOutput(JSON.stringify({ commands: [{ pluginId, command }] }));

describe('DAW-Executor: Variablennamen statt Werten', () => {
  it.each([['voice', 'speak(text)'], ['song', 'generate(prompt)'], ['biblio', 'search(Query)'], ['drop', 'pattern(preset)'], ['song', 'generate(prompt:)']])(
    'weist %s.%s ab', (plugin, command) => {
      const result = one(plugin, command);
      expect(result.ok).toBe(false);
      expect(result.commands).toEqual([]);
    });

  it('entfernt den mitgeschriebenen Variablennamen vor einem echten Wert', () => {
    expect(one('song', 'generate(prompt: tiefer Dub bei 121 BPM)').commands).toEqual([{ pluginId: 'song', command: 'generate(tiefer Dub bei 121 BPM)' }]);
    expect(one('voice', 'speak(text ist geduldig)').commands).toEqual([{ pluginId: 'voice', command: 'speak(text ist geduldig)' }]);
  });

  it('gibt dem Modell nach einem Platzhalter den Grund zurück und nimmt die korrigierte Antwort', async () => {
    const prompts: string[] = [];
    const answers = ['speak(text)', 'speak(Guten Abend)'];
    const result = await new DawExecutor(async (req) => {
      prompts.push(req.prompt);
      return { text: JSON.stringify({ commands: [{ pluginId: 'voice', command: answers[prompts.length - 1] }] }), provider: 'x', model: 'y' } as never;
    }).run('Sag: Guten Abend');
    expect(result.commands).toEqual([{ pluginId: 'voice', command: 'speak(Guten Abend)' }]);
    expect(prompts[1]).toContain('nur der Variablenname');
  });
});

describe('Prompt-Beispiele', () => {
  it('sind selbst gültig und stehen in keinem Testsatz', () => {
    const holdout = JSON.parse(readFileSync('scripts/production/executor-holdout-cases.json', 'utf8')) as Array<{ task: string }>;
    const tested = new Set([...EXECUTOR_EVAL_SET, ...holdout].map((item) => item.task.toLowerCase()));
    for (const [task, commands] of EXECUTOR_PROMPT_EXAMPLES) {
      expect(tested.has(task.toLowerCase()), task).toBe(false);
      expect(validateExecutorOutput(JSON.stringify({ commands }))).toMatchObject({ ok: true, commands });
    }
  });
});

describe('DAW-Executor: Länge der Anweisung', () => {
  const limit = Number(/1 <= len\(instruction\) <= (\d+)/.exec(readFileSync('services/audiomonastry-ai-runtime/handlers_fleet2026.py', 'utf8'))?.[1]);

  it('bleibt unter der Grenze des Pods, auch in der Korrekturrunde, und nennt die passenden Werte', async () => {
    expect(EXECUTOR_PROMPT_LIMIT).toBe(limit);
    for (const [task, hint] of [['Tempo 128', 'eq bands: 1-10'], ['Bass zwei dB anheben', 'eq bands: 1-10'], ['masterMONK Kompressor an, Ratio 3', 'comp.ratio 1..10'], ['dspMONK Limiter Ceiling -2 dB', 'limiter.ceiling -12..0'], ['Tempo 128. '.repeat(12), 'eq bands: 1-10']]) {
      const prompts: string[] = [];
      await new DawExecutor(async (req) => {
        prompts.push(req.prompt);
        return { text: JSON.stringify({ commands: Array.from({ length: 5 }, () => ({ pluginId: 'unbekannt'.repeat(20), command: 'x'.repeat(200) })) }), provider: 'x', model: 'y' } as never;
      }).run(task);
      expect(prompts).toHaveLength(2);
      for (const prompt of prompts) {
        expect(prompt.length, task).toBeLessThanOrEqual(limit);
        expect(prompt).toContain(hint);
        expect(prompt.endsWith(`Aufgabe: ${task.trim()}`)).toBe(true);
      }
    }
  });
});
