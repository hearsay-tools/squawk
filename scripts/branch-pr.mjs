import { spawn, spawnSync } from 'node:child_process';

// PR branches live in this repository; a fork or upstream default remote must not pick the PR.
export const PR_REPO = 'hearsay-tools/squawk';
export const PR_READ_MS = 30_000;
export const DEFAULT_PR_FIELDS = Object.freeze(['number', 'headRefName', 'isCrossRepository', 'body', 'labels']);

const lastLine = text => text.trim().split('\n').at(-1) ?? '';

function defaultRun(cmd, args, { timeout } = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', error => resolve({ code: 127, out, err: err + String(error) }));
    child.on('close', (code, signal) => {
      resolve({ code: code ?? 1, out, err, ...(signal ? { signal, killed: child.killed } : {}) });
    });
  });
}

const defaultIo = () => ({
  git: (...args) => spawnSync('git', args, { encoding: 'utf8' }).stdout ?? '',
  run: defaultRun,
});

/** The branch name `git push` targets for a local branch: the remote name under `push.default=upstream`, else the local name. */
export function pushedBranch(io, local) {
  const remote = (io.git('for-each-ref', '--format=%(push:remotename)', `refs/heads/${local}`) ?? '').trim();
  const ref = (io.git('rev-parse', '--symbolic-full-name', '@{push}') ?? '').trim();
  const prefix = `refs/remotes/${remote}/`;
  return remote && ref.startsWith(prefix) ? ref.slice(prefix.length) : local;
}

/**
 * The open same-repository PR for the checked-out branch as `{ pr }`; `{ none: true }` when the
 * branch has no open PR in `repo`; or `{ failed }` with the cause when Git or `gh` cannot answer.
 */
export async function readOpenPullRequest(io = defaultIo(), { fields = DEFAULT_PR_FIELDS, repo = PR_REPO, timeoutMs = PR_READ_MS } = {}) {
  const local = (io.git('rev-parse', '--abbrev-ref', 'HEAD') ?? '').trim();
  if (!local || local === 'HEAD') return { failed: 'HEAD is detached, so no branch names the PR' };
  const branch = pushedBranch(io, local);
  const requested = [...new Set([...fields, 'headRefName', 'isCrossRepository'])];
  // `--head` matches the branch name only: `gh pr view <branch>` reads a numeric name as a PR number.
  const command = `gh pr list --head ${branch} --state open`;
  const r = await io.run('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--repo', repo, '--json', requested.join(',')], { timeout: timeoutMs });
  if (r.killed) return { failed: `\`${command}\` was stopped at the ${timeoutMs / 1000} s bound` };
  if (r.code !== 0) return { failed: `\`${command}\` exited ${r.signal ?? r.code}: ${lastLine(r.err || r.out) || 'no output'}` };
  let prs;
  try { prs = JSON.parse(r.out); } catch { return { failed: `\`${command}\` printed no JSON` }; }
  if (!Array.isArray(prs)) return { failed: `\`${command}\` printed no list` };
  // A fork's PR can share the branch name; only this repository's branch is ours.
  const pr = prs.find(p => p?.headRefName === branch && p.isCrossRepository === false);
  if (!pr) return { none: true };
  if (requested.includes('labels') && !Array.isArray(pr.labels)) return { failed: `\`${command}\` printed no labels` };
  return { pr };
}
