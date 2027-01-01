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
const beforeRemoval = z.object({ projects: z.tuple([identity]), removedProjects: z.array(identity).optional() });
const afterRemoval = z.object({ projects: z.tuple([]), removedProjects: z.array(identity) });

/** removeProjectSync appends exactly the last project's identity. Old removals alone prove nothing. */
export function removedLastProject(previous: Buffer, observed: Buffer): boolean {
  const before = beforeRemoval.safeParse(JSON.parse(previous.toString('utf8')));
  const after = afterRemoval.safeParse(JSON.parse(observed.toString('utf8')));
  return before.success && after.success
    && isDeepStrictEqual(after.data.removedProjects, [...(before.data.removedProjects ?? []), before.data.projects[0]]);
}
