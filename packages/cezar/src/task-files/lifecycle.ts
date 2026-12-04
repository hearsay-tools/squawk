import { fileURLToPath } from 'node:url';
import { artifactKind } from './artifact-kind.ts';
import { provisionTaskFileDirectory } from './store.ts';

/** Generated run-owned location; never let inherited parent session paths leak into a child. */
export function provisionArtifactDirectory(dataDir: string, runId: string): string {
  return provisionTaskFileDirectory(artifactKind, dataDir, runId);
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export function artifactInstructions(directory: string | undefined): string {
  if (!directory) return '## Task artifacts\nArtifact storage is unavailable for this task. Do not claim that host files can be downloaded from the cockpit.';
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? '../index.ts' : '../index.js', import.meta.url));
  const command = [process.execPath, ...(source ? ['--import', import.meta.resolve('tsx')] : []), entry].map(quote).join(' ') + ' artifact publish';
  return `## Task artifacts\nTo let the user review a file outside the project, explicitly publish a snapshot with ${command} '<path>'. The command uses HSQ_ARTIFACTS_DIR (CEZ_ARTIFACTS_DIR fallback) and HSQ_TASK_ID (CEZ_TASK_ID fallback) from this session and returns JSON with a Markdown link. Include that returned link in your response. Republishing the same path updates that artifact group; pass --key '<key>' to group snapshots published from different paths. Project files can be linked by path and open inside the cockpit. Publish only intended deliverables, never credentials or unrelated private files. Limits: 10 MiB per file, 64 publications and 64 MiB per task. Snapshots survive worktree cleanup until task history is deleted. Publication is explicit, not automatic; files are not shared just because you mention their path.`;
}
