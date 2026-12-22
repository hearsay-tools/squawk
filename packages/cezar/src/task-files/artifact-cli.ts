import { artifactGroupKey, artifactKeySchema } from '@open-mercato/cezar-contract/artifacts';
import { productEnv } from '../core/product-env.ts';
import { dirname, join } from 'node:path';
import { movedProjectPath } from '../project-paths.ts';
import { publishArtifact } from './artifact-kind.ts';
import { assertProjectAdmitted, projectAdmissionRefusal } from '../server/cockpit-ownership.ts';

const HELP = `Usage: hsq artifact publish [--key <key>] [--] <path>
Publish an immutable local file snapshot from an active task. Returns JSON
with metadata, a task-relative preview link, and escaped Markdown.

Republishing the same path groups versions automatically. Pass --key <key> to
group snapshots published from different paths under one artifact.

Limits: 10 MiB per file; 64 publications and 64 MiB per task. No old
snapshots are evicted. Requires HSQ_ARTIFACTS_DIR and HSQ_TASK_ID supplied
by the task runner. Never publish credentials or unrelated private files.

--key <key>  Group key overriding the source path (1-200 chars, no control chars).
-h, --help   Show this help without task context.`;
/** The verbs `hsq artifact` accepts. */
export const ARTIFACT_COMMANDS: readonly string[] = ['publish'];

function parseArtifactKey(raw: string): string {
  const parsed = artifactKeySchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Invalid --key value');
  return parsed.data;
}

function parsePublishArgs(argv: readonly string[]): { source: string; key?: string } {
  if (!argv.length || !ARTIFACT_COMMANDS.includes(argv[0]!)) throw new Error(HELP);
  let key: string | undefined;
  let endOfFlags = false;
  const positionals: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!endOfFlags && arg === '--') { endOfFlags = true; continue; }
    if (!endOfFlags && (arg === '--key' || arg.startsWith('--key='))) {
      if (key !== undefined) throw new Error('--key may only be passed once');
      const value = arg === '--key' ? argv[++i] : arg.slice('--key='.length);
      if (value === undefined) throw new Error('--key requires a value');
      key = parseArtifactKey(value);
      continue;
    }
    if (!endOfFlags && arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    positionals.push(arg);
  }
  if (positionals.length !== 1) throw new Error(HELP);
  return key !== undefined ? { source: positionals[0]!, key } : { source: positionals[0]! };
}

function isHelpRequest(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') return false;
    if (i > 0 && argv[0] === 'publish' && arg === '--key') { i++; continue; }
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

export async function runArtifactCommand(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (isHelpRequest(argv)) { console.log(HELP); return 0; }
  try {
    const artifactsDir = productEnv('ARTIFACTS_DIR', env), taskId = productEnv('TASK_ID', env);
    if (!artifactsDir || !taskId) throw new Error(`Artifact task context is missing. Run this command inside an active Squawk task with HSQ_ARTIFACTS_DIR and HSQ_TASK_ID.`);
    const parsed = parsePublishArgs(argv);
    // `<dataDir>/runs/<task>-artifacts`: an unfinished migration finishes first; a project under a
    // migration fence takes no write.
    const dataDir = dirname(dirname(artifactsDir));
    if (projectAdmissionRefusal(dataDir)?.reason === 'journal') {
      await (await import('../project-migration/recovery.ts')).recoverProjectMigration(dirname(dirname(dataDir)));
    }
    assertProjectAdmitted(dataDir);
    // A task context from before a project migration names the old directory: refuse, write nothing.
    // Every launch makes the notes folder, and an older one seeded a handoff file: each marks a
    // moved task that never published.
    const runs = dirname(artifactsDir);
    const moved = [artifactsDir, join(runs, `${taskId}-notes`), join(runs, `${taskId}.handoff.md`)].find(movedProjectPath);
    if (moved) {
      throw new Error(`The task context is out of date: a project migration moved ${moved} to ${movedProjectPath(moved)}. `
        + 'Nothing was published. Continue the task from the cockpit so it gets its new paths');
    }
    const metadata = await publishArtifact(
      artifactsDir,
      taskId,
      parsed.source,
      parsed.key !== undefined ? { key: parsed.key } : undefined,
    );
    const groupKey = artifactGroupKey(metadata);
    const prefix = `/p/${encodeURIComponent(productEnv('PROJECT_ID', env) || 'default')}`;
    const link = `${prefix}/tasks/${metadata.runId}/files?artifact=${metadata.id}`;
    const label = metadata.name.replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').replace(/[\\`*_{}[\]()#+.!|<>~-]/g, '\\$&');
    console.log(JSON.stringify({ ...metadata, groupKey, link, markdown: `[${label}](${link})` }));
    return 0;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Artifact publication failed' }));
    return 1;
  }
}
