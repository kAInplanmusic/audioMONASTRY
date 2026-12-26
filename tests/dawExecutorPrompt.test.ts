/**
 * Miete 2026-12-26: das Executor-Modell schrieb Variablennamen statt Werten ("speak(text)", "generate(prompt: …)").
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DawExecutor, EXECUTOR_PROMPT_EXAMPLES, validateExecutorOutput } from '../src/core/ai/dawExecutor';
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
