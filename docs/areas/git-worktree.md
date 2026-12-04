# Git and worktrees (`packages/cezar/src/git-*.ts`, `workspaces/`)

Git subprocess environment scrubbing (`GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`) is enforced by `cez/git-spawn-outside-helper` (`packages/cezar/src/git-command.ts`). Worktree mutation locks follow [ADR 0076](../adr/0076-hold-worktree-mutation-claims-without-a-keeper.md).

## Irreducible Git safety invariants

- **Single task-diff anchor:** Always compute task diff bases through `resolveTaskDiffBase` (`packages/cezar/src/git-diff-base.ts`), never raw `git merge-base` against stale local `main` (caused five-figure fake diffs on review branches).
- **Autosave branch safety:** Autosave commits only on the task branch; any edit to `autosaveCommit` must keep its concurrency-race comment ("The save is not atomic") accurate.
- **Process-group exit proof after timeout:** Timed-out Git commands can leave child processes running. Before rolling back, retrying, or releasing a mutation claim, prove process-group exit with `kill(-pgid, 0) === ESRCH` (never `ps` or a PID snapshot). On Windows (no group probe), release the claim and skip rollback/retry.
- **Plumbing-only deletion/discard proofs:** Proofs over Git state MUST use plumbing with `--no-replace-objects` and `--ignore-submodules=none`, never `merge` or `merge-tree` (vulnerable to `merge=ours`, `refs/replace`, and `diff.ignoreSubmodules=all`). Test all three hazards against a real repo.
- **Commit-report pinning:** Resolve the commit SHA once and pin `--attr-source=<sha>`, a private index, and `--no-textconv`, verified with a PATH-shim test.
- **Workspace kind dispatch:** Keep worker workspace-kind behavior in `packages/cezar/src/delegation/workspace-kinds.ts`.

## Stacked / overlapping branch workflow

- Use one worktree per branch (switching branches in a worktree invalidates Squeal's cache and cold-boots the test server).
- Open stacked PRs against `main` (CI triggers on PRs targeting `main`).
- After the base PR squash-merges, restack with `npm run restack -- <base PR>`.
