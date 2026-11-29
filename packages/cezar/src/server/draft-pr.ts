import { fallbackProjectWriteError } from '../project-paths.ts';
import { productEnv } from '../core/product-env.ts';
import { withoutHomeEnv } from '../core/agent-env.ts';
import { runGit, type RunGitError } from '../git-command.ts';
import { exactLineIndex, nextLineIndex } from '@open-mercato/cezar-contract/handoff';
import { autosaveCommit } from '../autosave-commit.ts';
import { headLeftTaskBranch } from '../task-branch-head.ts';
import type { RunRecord } from '../runs/store.ts';
import { NO_FORGE_REASON, type ProjectForge } from './project-forge.ts';

// ---- draft-PR creation (review gate, spec 009) ------------------------------
// Final autosave-commit → `git push -u origin cez/<id8>` → the project forge's
// `createPullRequest` (spec 2026-11-28-forge-plugin-seam), git executed in the task
// worktree. Every failure maps to a one-line human error — the GUI shows it as a toast
// plus the manual `git merge <branch>` fallback. Never throws.

const PUSH_TIMEOUT_MS = 60_000;
const PROGRESS_LINES_MAX = 10;
/** The number of the fake PR a dry run reports. */
const DRY_RUN_PR_NUMBER = 777;

export type DraftPrOutcome =
  | { ok: true; url: string; dryRun: boolean }
  | { ok: false; error: string };

export interface DraftPrInput {
  run: RunRecord;
  /** The task's handoff.md — becomes the PR body (goal + progress skim). */
  handoffText: string;
  /** The project's forge; null when no forge serves the project's remote. */
  projectForge: ProjectForge | null;
}

export async function createDraftPr(input: DraftPrInput): Promise<DraftPrOutcome> {
  const { run, projectForge } = input;
  const worktree = run.worktreePath;
  const branch = run.branch;
  if (!worktree || !branch) {
    return { ok: false, error: 'this task has no worktree/branch to publish' };
  }

  const refusal = fallbackProjectWriteError(worktree);
  if (refusal) return { ok: false, error: refusal };

  const unsaved = await saveFinalWork(worktree, branch);
  if (unsaved) return { ok: false, error: unsaved };
  if (!projectForge) return { ok: false, error: `${NO_FORGE_REASON} Merge the branch locally.` };

  // DRY-RUN (HSQ_DRY_RUN=1): no push, no forge call — simulate success with the forge's URL of
  // a fake PR, so the whole review → PR flow is testable without a forge.
  if (productEnv('DRY_RUN') === '1') {
    return { ok: true, url: projectForge.forge.pullRequestUrl({ ...projectForge.remote, number: DRY_RUN_PR_NUMBER }), dryRun: true };
  }

  const remote = await execGit(['remote', 'get-url', 'origin'], worktree);
  if (!remote.ok || !remote.stdout.trim()) {
    return { ok: false, error: 'no git remote — add one (git remote add origin <url>) or merge the branch locally' };
  }

  const push = await execGit(['push', '-u', 'origin', branch], worktree, PUSH_TIMEOUT_MS);
  if (!push.ok) {
    return { ok: false, error: `git push failed — ${tail(push.stderr) || 'unknown error'}` };
  }

  const body = buildPrBody(input.handoffText, run.task);
  // Target the branch the worktree forked from (config `baseBranch`) — without
  // --base, gh aims at the repo default (main) even when work started on
  // develop. `origin/x` normalizes to `x`; a raw sha (detached-HEAD fork
  // point) can't be a PR base, so the forge falls back to the default branch.
  const prBase = run.baseBranch?.replace(/^origin\//, '');
  const base = prBase && !/^[0-9a-f]{7,40}$/i.test(prBase) ? prBase : undefined;
  const pr = await createForgePullRequest(projectForge, { branch, ...(base ? { base } : {}), title: run.title, body, draft: true });
  if (!pr.ok) return pr;
  // The run records only a URL its own forge reads back as a PR.
  if (!readsBack(projectForge, pr.url)) return { ok: false, error: 'forge returned no PR URL' };
  return { ok: true, url: pr.url, dryRun: false };
}

/** Whether the forge parses `url` as one of its PRs; a parser that throws says no. */
function readsBack({ forge }: ProjectForge, url: string): boolean {
  try { return forge.parsePullRequestUrl(url) !== null; } catch { return false; }
}

/** The forge's `createPullRequest`, held to its never-throws contract. */
async function createForgePullRequest(
  { forge, client }: ProjectForge, input: Parameters<ProjectForge['client']['createPullRequest']>[0],
): Promise<DraftPrOutcome> {
  try {
    const outcome = await client.createPullRequest(input);
    if (!outcome.ok) return { ok: false, error: outcome.error };
    return typeof outcome.url === 'string' ? { ok: true, url: outcome.url, dryRun: false } : { ok: false, error: 'forge returned no PR URL' };
  } catch (error) {
    return { ok: false, error: `forge \`${forge.id}\` could not create the PR — ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Why the task branch cannot hold the run's final state, or `undefined` once it does. */
async function saveFinalWork(worktree: string, branch: string): Promise<string | undefined> {
  // Final autosave: the branch must hold everything before it leaves the box.
  // This is the LAST flush — unlike the turn-end and run-finalize ones there is
  // no later autosave to pick the work up, so a refusal (conflicted tree) or a
  // failed commit has to stop the publish instead of silently opening a PR from
  // a branch that is missing the run's final state. `taskBranch` commits only onto
  // the branch the push publishes, and skips while HEAD is elsewhere.
  const saved = await autosaveCommit(worktree, 'pre-PR', { taskBranch: branch });
  if (saved === 'refused') return 'worktree has unresolved merge conflicts — resolve them, then publish again';
  if (saved === 'failed') return 'could not commit the final changes — check git status in the worktree';
  // The push publishes the task branch: with HEAD elsewhere, the final work is not on it
  // (hearsay-tools/squawk#1110). Checked after the save, so a clean tree that skipped the
  // save's own HEAD read is covered too. Refuse and let the agent decide where its work belongs.
  const left = await headLeftTaskBranch(worktree, branch);
  if (left || saved !== 'skipped') return left;
  return 'worktree HEAD moved during the final autosave — publish again';
}

/**
 * PR body from the handoff journal: the "## Goal" section (task text as
 * fallback) + the first ~10 lines of "## Progress log" (newest first) +
 * the Squawk footer.
 */
export function buildPrBody(handoffText: string, task: string): string {
  const goal = section(handoffText, '## Goal') || task.trim();
  const progress = section(handoffText, '## Progress log').split('\n').filter((l) => l.trim()).slice(0, PROGRESS_LINES_MAX).join('\n');
  const parts = ['## Goal', '', goal];
  if (progress) parts.push('', '## Progress log', '', progress);
  parts.push('', '---', '', `🤖 made with Squawk`);
  return parts.join('\n');
}

/** Text of one `## Header` section, up to the next `## ` header, with LF line endings. The header
 *  is a whole line (hearsay-tools/cezarion#1147), so a Goal that quotes one is never taken for it. */
function section(text: string, header: string): string {
  const start = exactLineIndex(text, header);
  if (start < 0) return '';
  const rest = text.slice(nextLineIndex(text, start)).replaceAll('\r\n', '\n');
  const next = rest.indexOf('\n## ');
  return (next >= 0 ? rest.slice(0, next) : rest).trim();
}

/** Last 3 stderr lines, pipe-joined — enough context, toast-sized. */
function tail(stderr: string): string {
  return stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 300);
}

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function execGit(args: string[], cwd: string, timeoutMs = 30_000): Promise<ExecResult> {
  // Nobody can answer a prompt here: git opens /dev/tty directly, so
  // piped stdio is not enough to stop it. Without this a `git push` that
  // cannot authenticate hangs for the whole timeout and surfaces as a
  // blank one-minute stall instead of git's own "could not read Username".
  const env = { GIT_TERMINAL_PROMPT: '0' };
  const baseEnv = withoutHomeEnv(process.env);
  return runGit(args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env, baseEnv })
    .then(({ stdout, stderr }) => ({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '' }),
      (error: RunGitError) => ({ ok: false, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
}
