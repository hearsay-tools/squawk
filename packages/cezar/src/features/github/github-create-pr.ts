import { execFile, type ExecFileException } from 'node:child_process';
import { withoutHomeEnv } from '../../core/agent-env.ts';
import type { ForgeCreatePullRequestInput, ForgeCreatePullRequestOutcome } from '../../core/forge-registry.ts';
import { gitEnv, gitSync } from '../../git-command.ts';
import { ghRepository, runGhCommand, type GithubProject } from './github-cli.ts';
import type { GithubRepoRef } from './github-shared.ts';

// `gh pr create` for the GitHub forge's `createPullRequest`. Squawk already saved and pushed the
// branch to `origin` (`server/draft-pr.ts`), so the pull request opens in that repository.

const PR_URL_RE = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/;
const CREATE_TIMEOUT_MS = 60_000;

/**
 * `gh pr create` in `repository` for a branch Squawk already pushed there, run in the project. Every
 * failure maps to a one-line human error. Never throws.
 */
export async function createGithubPullRequest(project: GithubProject, repository: GithubRepoRef | null, input: ForgeCreatePullRequestInput): Promise<ForgeCreatePullRequestOutcome> {
  if (!repository) return { ok: false, error: 'This project has no GitHub remote.' };
  const pr = await execGh(
    ['pr', 'create', '--repo', ghRepository(repository), ...(input.draft ? ['--draft'] : []), '--head', input.branch, ...(input.base ? ['--base', input.base] : []), '--title', input.title, '--body', input.body],
    project,
  );
  if ('refused' in pr) return { ok: false, error: pr.refused };
  if (!pr.ok) {
    if (pr.notFound) {
      return { ok: false, error: 'gh not found — install the GitHub CLI and run `gh auth login`, or merge the branch locally' };
    }
    const hint = /auth|log ?in|credential/i.test(pr.stderr) ? ' (try `gh auth login`)' : '';
    return { ok: false, error: `gh pr create failed — ${tail(pr.stderr) || 'unknown error'}${hint}` };
  }

  // gh prints the PR URL on stdout; some versions echo it to stderr instead.
  const match = PR_URL_RE.exec(`${pr.stdout}\n${pr.stderr}`);
  if (!match) {
    return { ok: false, error: 'gh pr create returned no PR URL — check `gh pr list` manually' };
  }
  return { ok: true, url: match[0] };
}

/** Last 3 stderr lines, pipe-joined — enough context, toast-sized. */
function tail(stderr: string): string {
  return stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 300);
}

type GhOutcome = { ok: boolean; stdout: string; stderr: string; notFound: boolean; code: ExecFileException['code']; killed: boolean | undefined };

async function execGh(args: string[], project: GithubProject): Promise<GhOutcome | { refused: string }> {
  // Nobody can answer a prompt here: a credential helper gh starts must not open /dev/tty.
  const base = gitEnv({ GIT_TERMINAL_PROMPT: '0' }, withoutHomeEnv(process.env));
  try {
    return await runGhCommand(project, base, ({ file, env }) => new Promise<GhOutcome>((resolve) => {
      execFile(file, args, { cwd: project.repoRoot, timeout: CREATE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', env },
        (error: ExecFileException | null, stdout: string | undefined, stderr: string | undefined) => resolve({
          ok: !error, stdout: stdout ?? '', stderr: stderr ?? '', notFound: error?.code === 'ENOENT', code: error?.code, killed: error?.killed,
        }));
    }));
  } catch (error) { return { refused: error instanceof Error ? error.message : String(error) }; }
}

/**
 * `origin`, or the first remote, with its URL as `git` resolves it: null without a remote, undefined
 * when git fails. Synchronous, because a cache key waits for it.
 */
export function readGitRemote(repoRoot: string): { name: string; url: string } | null | undefined {
  const git = (args: string[]) => gitSync(args, { cwd: repoRoot, timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const names = git(['remote']).split('\n');
    const name = names.includes('origin') ? 'origin' : names[0];
    return name ? { name, url: git(['remote', 'get-url', name]) } : null;
  } catch {
    return undefined;
  }
}
