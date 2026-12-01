# Hold worktree mutation claims without a keeper process

Accepted for hearsay-tools/squawk#4430. Supersedes the keeper of
[ADR 0003](0003-isolate-git-metadata-mutations.md); the rest of ADR 0003 (private-index reads, the
lock's key and its bakery queue) stays in force.

## Context

ADR 0003 serializes worktree mutations across processes with one claim file per mutation under
`<git common dir>/cezar-worktree-mutations/`, ordered by a Lamport bakery. A claim must outlive a
caller that dies while its git still runs, and only the kernel group probe (`kill(-pgid, 0)`
answering `ESRCH`) may prove that git and its children are gone: a PID or `ps` snapshot can miss a
member forked while it runs.

Until now each mutation started a keeper: a Node process that led its own process group, wrote the
claim with its PID and ran every Git command as its child. The keeper cost about 83 ms of CPU per
mutation (Node with the tsx loader in source mode). A run creates a worktree under the lock, so the
cost scaled with runs: 43 keepers, 3.6 s of 21.6 s CPU, in
`runners/fixture/waits-fixture-base-parity.test.ts`, a file over its 60 s cap in merge groups.

## Decision

The caller holds its own claim, and each Git command gets its own process group:

1. A claim names its caller: `{ caller, start, ticket, gitRunning, group?, operation?, owner? }`.
   `start` is the caller's start identity (`processStartToken`), so a PID that a new process reused
   (a restarted container's PID 1) does not hold the claim.
2. Each Git command starts through `spawnGatedGit` (`git-command.ts`): `/bin/sh` as the leader of a
   new process group, held at a gate that reads one line from a pipe and then `exec`s git. The
   caller records the group in its claim (`gitRunning: true, group`) and only then opens the gate.
   A caller that dies before opening it closes the pipe; sh reads end of file and exits, so git
   never starts. No interval exists in which git runs and the claim does not name its group.
3. A reader keeps a claim while its caller runs. Once the caller is gone it reads the claim again,
   because a dead caller cannot change it any more and the first read may predate a recorded group,
   then keeps it while the recorded group exists. Otherwise it removes the claim.
4. Git's stdin, stdout and stderr are files beside the claim (`.in`, `.out`, `.err`), so git can
   finish after its caller dies; a pipe would end it with `SIGPIPE`. Removing a claim removes them.
5. A timeout sends SIGTERM to the command's group and waits up to 10 s for the group probe to answer
   `ESRCH`. On every POSIX host that proves the children gone; ADR 0003 could prove it on Linux only,
   through `/proc`. If members remain, the caller rewrites its claim as a group claim
   `{ pid: <group>, ticket, gitRunning: true }`: it stays until the group is gone, after the caller
   has moved on or exited.
6. A group claim is also the shape a keeper wrote. A reader probes its `pid` as a group, as before,
   so a claim left by an older version still holds. A caller claim has no `pid`, so an older reader
   refuses it as invalid (its mutation fails with `coordination failed`) instead of reclaiming it.
7. Windows has no process groups. The caller sets `gitRunning` before git starts and clears it after
   git exits; a reader that finds the caller gone with `gitRunning` set cannot prove the claim free
   and refuses, as it did for a dead keeper.

## Consequences

- A mutation starts no Node process. Each Git command under the lock costs one extra `exec` of
  `/bin/sh` (about 1 ms) and three small files.
- A caller that dies between commands frees its claim at once; one that dies while git runs frees
  it when git's group is gone.
- The claim keeps no time-based expiry. A caller that lives but never finishes its operation holds
  the lock, as a live keeper did.

## Considered options

- **Keep the keeper, start it faster.** Native type stripping saves about 17 ms of the 83 ms; the
  process start remains.
- **Record the group right after an ungated spawn.** A caller killed between the spawn and the write
  leaves git running under a claim that names only a dead caller: a reader frees it while git
  writes.
- **Find the orphaned git by an environment marker or a `/proc` scan.** A snapshot, which a fork can
  race (ADR 0003).
- **Expire claims by heartbeat or age.** Rejected by ADR 0003: a slow or stopped git would overlap
  the next mutation.

Implementation: [git-worktree-claims.ts](../../packages/cezar/src/git-worktree-claims.ts),
[git-worktree-lock.ts](../../packages/cezar/src/git-worktree-lock.ts),
[git-command.ts](../../packages/cezar/src/git-command.ts) (`spawnGatedGit`).

Coverage: [git-worktree-lock.test.ts](../../packages/cezar/src/git-worktree-lock.test.ts),
[git-worktree-race.test.ts](../../packages/cezar/src/git-worktree-race.test.ts),
[git-worktree-add-retry.test.ts](../../packages/cezar/src/git-worktree-add-retry.test.ts).
