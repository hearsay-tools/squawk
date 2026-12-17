import { unlink } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { projectPaths } from '../project-paths.ts';
import { loadWorkflows } from '../workflows/load.ts';

type DeletedWorkflow = { path: string } | { error: string; status: 400 | 404 | 409 | 500 };
/** Delete only file workflows under the write root. */
export async function deleteSavedWorkflow(repoRoot: string, name: string): Promise<DeletedWorkflow> {
  const { workflows } = await loadWorkflows(repoRoot);
  const workflow = workflows.find(item => item.name === name);
  if (!workflow) return { error: `unknown workflow: ${name}`, status: 404 };
  if (workflow.source !== 'file' || !workflow.path) return { error: 'built-in workflows cannot be deleted', status: 400 };
  const target = resolve(workflow.path);
  if (!target.startsWith(resolve(projectPaths(repoRoot).write, 'workflows') + sep)) return { error: 'refusing to delete a file outside the workflows dir', status: 400 };
  try { await unlink(target); }
  catch (error) { return { error: error instanceof Error ? error.message : String(error), status: 500 }; }
  return { path: target };
}
