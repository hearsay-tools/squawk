import type { RunSummary } from '@open-mercato/cezar-contract/runs';
import type { RunDatabase } from './run-database.ts';
import { parseStoredSummary } from './run-summary-page.ts';

type Task = Pick<RunSummary, 'id' | 'finishedAt' | 'status' | 'costUsd'> & {
  delegation?: { role: string; parentRunId?: string } | undefined;
};

export interface FinishedTotal { count: number; costUsd?: number }

export function addFinished(total: FinishedTotal, part: FinishedTotal): void {
  total.count += part.count;
  if (part.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + part.costUsd;
}

/** Only a root contributes a finish. Each run's cost covers its own steps, not its children. */
export function finishedTotal(tasks: Iterable<Task>, since: number): FinishedTotal {
  const children = new Map<string, Task[]>();
  const pending: Task[] = [];
  for (const task of tasks) {
    if (task.delegation?.role === 'worker') {
      const parent = task.delegation.parentRunId;
      if (!parent) continue;
      const family = children.get(parent) ?? [];
      family.push(task);
      children.set(parent, family);
    } else if (task.status === 'done' && task.finishedAt && Date.parse(task.finishedAt) >= since) {
      pending.push(task);
    }
  }
  const total: FinishedTotal = { count: pending.length };
  const seen = new Set<string>();
  for (const task of pending) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    if (task.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + task.costUsd;
    for (const child of children.get(task.id) ?? []) pending.push(child);
  }
  return total;
}

/** Include held tasks as seeds too: an unsaved finish can already have stored workers. */
export function storedFinished(db: RunDatabase, since: number, held: ReadonlyMap<string, Task> = new Map(), deleted?: ReadonlySet<string>): FinishedTotal | null {
  const tasks = new Map(held);
  for (const row of db.finishedFamilies(since, [...held.keys()])) {
    if (held.has(row.id) || deleted?.has(row.id)) continue;
    const task = parseStoredSummary(row.summary);
    if (!task || task.id !== row.id) return null;
    tasks.set(task.id, task);
  }
  return finishedTotal(tasks.values(), since);
}
