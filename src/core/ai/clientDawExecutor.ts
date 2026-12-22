import { parseLocalDawCommand } from './localDawCommands';
import { validateExecutorOutput } from './dawExecutor';
import type { MoaPlan } from './MoaAgent';

/** Same-origin authenticated command proposals; execution keeps existing locks. */
export async function requestDawPlan(task:string):Promise<MoaPlan> {
  const local = parseLocalDawCommand(task);
  if (local) {
    const checked = validateExecutorOutput(JSON.stringify({ commands: [local] }));
    if (!checked.ok) throw new Error('Lokaler Befehl passt nicht zum DAW-Katalog');
    return { task, provider: 'local-rules', createdAt: Date.now(), raw: checked.json,
      steps: checked.commands.map(command => ({ ...command, prompt: task })) };
  }
  const response=await fetch('/api/ai/executor',{
    method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',
    body:JSON.stringify({task}),signal:AbortSignal.timeout(45_000),
  });
  if (response.status === 422) {
    // Rückfrage oder Ablehnung in Klartext zeigen statt nur einer Statusnummer.
    const errors = (await response.json().catch(() => null) as { errors?: unknown } | null)?.errors;
    if (Array.isArray(errors) && typeof errors[0] === 'string') throw new Error(errors[0].slice(0, 300));
  }
  if (!response.ok) throw new Error(`DAW-Steuerung fehlgeschlagen (HTTP ${response.status})`);
  const body=await response.json() as Record<string,unknown>;
  const checked=validateExecutorOutput(JSON.stringify({commands:body.commands}));
  if (body.ok !== true || !checked.ok) throw new Error('DAW-Steuerung lieferte keinen gültigen Befehl');
  return {task,provider:String(body.provider ?? 'local'),createdAt:Date.now(),raw:checked.json,
    steps:checked.commands.map(command=>({...command,prompt:task}))};
}
