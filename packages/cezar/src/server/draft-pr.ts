import { fallbackProjectWriteError } from '../project-paths.ts';
import { productEnv } from '../core/product-env.ts';
import { withoutHomeEnv } from '../core/agent-env.ts';
import { gitExited, runGit, type RunGitError } from '../git-command.ts';
import { isSafeGitRef } from '../git-refs.ts';
import { githubAuthorEnv } from '../core/github-login-runtime.ts';
import { AUTOSAVE_SUBJECT_PREFIX, autosaveCommit, NEUTRAL_AUTHOR } from '../autosave-commit.ts';
import { headLeftTaskBranch } from '../task-branch-head.ts';
import type { RunRecord } from '../runs/store.ts';
import { taskWorkspaceOf } from '../runs/task-workspace.ts';
import { autosaveAuthor, NEUTRAL_AUTHOR_WARNING } from '../workflows/run/autosave-author.ts';
import { cockpitGitLogin, gitOnRemote, type GitLogin } from './cockpit-git-login.ts';
import type { ProjectContext } from './project-context.ts';
import { NO_FORGE_REASON, type ProjectForge } from './project-forge.ts';

// ---- draft-PR creation (review gate, spec 009) ------------------------------
// Final autosave-commit → `git push -u origin cez/<id8>` → the project forge's
// `createPullRequest` (spec 2026-11-28-forge-plugin-seam), git executed in the task
// worktree. Every failure maps to a one-line human error — the GUI shows it as a toast
// plus the manual `git merge <branch>` fallback. Never throws.

const PUSH_TIMEOUT_MS = 60_000;
/** The newest commits that the PR body names. */
const COMMIT_SUBJECTS_MAX = 20;
/** The number of the fake PR a dry run reports. */
const DRY_RUN_PR_NUMBER = 777;

export type DraftPrOutcome =
  | { ok: true; url: string; dryRun: boolean }
  | { ok: false; error: string };

export interface DraftPrInput {
  run: RunRecord;
  /** The project's forge; null when no forge serves the project's remote. */
  projectForge: ProjectForge | null;
  project: Pick<ProjectContext, 'root' | 'dataDir' | 'home'>;
  /** Writes a note in the task's timeline. */
  note(message: string): void;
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

  const login = cockpitGitLogin(input.project, worktree);
  const usable = await login();
  if (!usable.ok) return usable;
  const unsaved = await saveFinalWork(input, worktree, branch);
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

  const unpushed = await pushTaskBranch(worktree, branch, login);
  if (unpushed) return { ok: false, error: unpushed };

  const body = buildPrBody(run.task, await commitSubjects(run, worktree, branch));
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

/** Push the task branch with the login that the PR will have. Gives the reason when the PR cannot follow. */
async function pushTaskBranch(worktree: string, branch: string, login: GitLogin): Promise<string | undefined> {
  // The save can take time, and `git` reads the token of the login when it pushes.
  const pushAs = await login();
  if (!pushAs.ok) return pushAs.error;
  const push = await gitOnRemote(pushAs, login, env => execGit(['push', '-u', 'origin', branch], worktree, PUSH_TIMEOUT_MS, env));
  if (!push.ok) return push.error;
  if (!push.result.ok) return `git push failed — ${tail(push.result.stderr) || 'unknown error'}`;
  // The forge reads the setting again. One action has one login, so a change during the push stops it.
  const openAs = await login();
  if (!openAs.ok) return openAs.error;
  return openAs.env?.GH_CONFIG_DIR === pushAs.env?.GH_CONFIG_DIR ? undefined
    : 'the Cockpit login changed during the push — create the draft PR again';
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
async function saveFinalWork({ run, project, note }: DraftPrInput, worktree: string, branch: string): Promise<string | undefined> {
  // Final autosave: the branch must hold everything before it leaves the box.
  // This is the LAST flush — unlike the turn-end and run-finalize ones there is
  // no later autosave to pick the work up, so a refusal (conflicted tree) or a
  // failed commit has to stop the publish instead of silently opening a PR from
  // a branch that is missing the run's final state. `taskBranch` commits only onto
  // the branch the push publishes, and skips while HEAD is elsewhere.
  const author = autosaveAuthor(run.agentsLogin, project.root, project.home);
  const saved = await autosaveCommit(worktree, 'pre-PR', { taskBranch: branch, ...(author ? { env: githubAuthorEnv(author) } : {}) });
  if (saved === 'committed' && author === NEUTRAL_AUTHOR) note(NEUTRAL_AUTHOR_WARNING);
  if (saved === 'refused') return 'worktree has unresolved merge conflicts — resolve them, then publish again';
  if (saved === 'failed') return 'could not commit the final changes — check git status in the worktree';
  // The push publishes the task branch: with HEAD elsewhere, the final work is not on it
  // (hearsay-tools/squawk#1110). Checked after the save, so a clean tree that skipped the
  // save's own HEAD read is covered too. Refuse and let the agent decide where its work belongs.
  const left = await headLeftTaskBranch(worktree, branch);
  if (left || saved !== 'skipped') return left;
  return 'worktree HEAD moved during the final autosave — publish again';
}

/** The subjects of the task's own commits on the branch, oldest first, without Squawk's autosaves. */
async function commitSubjects(run: RunRecord, worktree: string, branch: string): Promise<string[]> {
  const workspace = taskWorkspaceOf(run);
  const base = workspace.baselineSha ?? run.baseBranch;
  if (base === undefined || !isSafeGitRef(base)) return [];
  const log = await execGit(['log', '--format=%s', '--no-merges', `${base}..refs/heads/${branch}`, '--'], worktree);
  if (!log.ok) return [];
  return log.stdout.split('\n').filter(subject => subject && !subject.startsWith(AUTOSAVE_SUBJECT_PREFIX)).slice(0, COMMIT_SUBJECTS_MAX).reverse();
}

/** PR body: the task's text, the branch's commit subjects, the Squawk footer. */
export function buildPrBody(task: string, commits: readonly string[]): string {
  const parts = ['## Goal', '', task.trim()];
  if (commits.length) parts.push('', '## Commits', '', ...commits.map(subject => `- ${subject}`));
  parts.push('', '---', '', `🤖 made with Squawk`);
  return parts.join('\n');
}

/** Last 3 stderr lines, pipe-joined — enough context, toast-sized. */
function tail(stderr: string): string {
  return stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 300);
}

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exited?: boolean;
}

function execGit(args: string[], cwd: string, timeoutMs = 30_000, login?: Record<string, string | undefined>): Promise<ExecResult> {
  // Nobody can answer a prompt here: git opens /dev/tty directly, so
  // piped stdio is not enough to stop it. Without this a `git push` that
  // cannot authenticate hangs for the whole timeout and surfaces as a
  // blank one-minute stall instead of git's own "could not read Username".
  const env = { ...login, GIT_TERMINAL_PROMPT: '0' };
  const baseEnv = withoutHomeEnv(process.env);
  return runGit(args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env, baseEnv })
    .then(({ stdout, stderr }) => ({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '' }),
      (error: RunGitError) => ({ ok: false, stdout: error.stdout ?? '', stderr: error.stderr ?? '', exited: gitExited(error) }));
}
