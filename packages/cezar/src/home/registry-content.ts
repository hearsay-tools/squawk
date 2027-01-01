import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

/** Count only registry collections. Other home files never acquire a reset flag. */
export function registryCount(file: string, bytes: Buffer | null): number | undefined {
  const key = file === 'config.json' ? 'projects' : file === 'agent-accounts.json' ? 'accounts' : undefined;
  if (!key || bytes === null) return undefined;
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const entries: unknown = (value as Record<string, unknown>)[key];
    return Array.isArray(entries) ? entries.length : 0;
  } catch { return undefined; }
}

const identity = z.object({ id: z.string().min(1), root: z.string().min(1) });
const beforeRemoval = z.object({ projects: z.array(identity).min(1), removedProjects: z.array(identity).optional() });
const afterRemoval = z.object({ projects: z.tuple([]), removedProjects: z.array(identity) });

/** removeProjectSync appends exactly the last project's identity. Old removals alone prove nothing. */
export function removedLastProject(previous: Buffer, observed: Buffer, source: 'journal' | 'rotations' = 'journal'): boolean {
  const before = beforeRemoval.safeParse(JSON.parse(previous.toString('utf8')));
  const after = afterRemoval.safeParse(JSON.parse(observed.toString('utf8')));
  if (!before.success || !after.success) return false;
  const { projects, removedProjects = [] } = before.data;
  if (source === 'journal') {
    return projects.length === 1 && isDeepStrictEqual(after.data.removedProjects, [...removedProjects, projects[0]]);
  }
  // Daily pruning can skip several removals. Each missing project needs a new, matching record.
  const key = ({ id, root }: z.infer<typeof identity>) => JSON.stringify([id, root]);
  const added = new Set(after.data.removedProjects.map(key));
  for (const old of removedProjects) added.delete(key(old));
  return projects.every(project => added.delete(key(project)));
}

/** A retained snapshot can establish the order even when the removal rotation was pruned. */
export function recordsRemoval(removed: Buffer, snapshot: Buffer): boolean {
  const [project] = beforeRemoval.parse(JSON.parse(removed.toString('utf8'))).projects;
  const rows = z.object({ removedProjects: z.array(identity) }).safeParse(JSON.parse(snapshot.toString('utf8')));
  return rows.success && rows.data.removedProjects.some(row => isDeepStrictEqual(row, project));
}
