# Teardown

A worker that cannot be destroyed holds one of the 32 worker slots and its
worktree. Tear each one down in this order:

1. Wait until `hsq worker inspect <id>` shows it settled. Destroying a running
   worker records it `cancelled`.
2. Collect its latest settled revision (`hsq worker collect <id>`). Copy any
   report, proof or friction draft out of its worktree first.
3. For an unmerged worker or a dirty worktree, complete the
   [recovery checkpoint](checkpoint.md) before changing its worktree.
   A failed checkpoint blocks checkout and destruction. The coordinator
   enforces this gate; `hsq worker destroy` does not verify that recovery copy.
4. After the required checkpoint succeeds, in its worktree:
   `git checkout --force cez/<id8>` when it switched branch (the identity
   check refuses any other branch). This permits checkout over saved local
   changes. Then run
   `.ai/scripts/test-env-down.sh` when `.ai/qa/test-env.json` exists, then
   `squeal stop`, guarded with `test -d <worktree>`.
5. Leave `<worktree>/.ai/qa/test-env-lease.sqlite` to `hsq worker destroy`. It
   reclaims a lease only when the holder's process and process group have both
   exited (hearsay-tools/cezarion#2161), and keeps the worktree otherwise.
6. `hsq worker destroy <id>`. On "worktree mutation lock is busy", retry after
   another worker's spawn or Git operation ends. Destroy refuses a worker that
   holds work: uncommitted files, or commits that no branch and no
   remote-tracking ref reaches
   ([Owned workers](../../../../docs/workers.md)). The checkpoint refs of step 3
   do not count as such refs. Compare the refusal's `work` field
   (`uncommittedFiles`, `unreached`) with the checkpoint record. The verified
   checkpoint holds an unreached SHA when, for `sha` or one of the record's
   unreached commits as `<kept>`,
   `git -C "$coordinator" merge-base --is-ancestor <SHA> <kept>` succeeds: the
   bundle holds each kept commit with its ancestors; it holds
   the uncommitted files through its index and worktree patches and its file
   copies. The refusal lists at most 10 SHAs; the checkpoint covers the rest
   because it saved a ref for every reflog commit outside the head's history.
   When the checkpoint holds all of it, run
   `hsq worker destroy <id> --discard-work`. When it does not, return to
   step 3; never discard work that no checkpoint holds.
7. When destroy still reports that resource identity could not be verified,
   or keeps a lease, find what holds the worktree: a process with its cwd there (`ps`, `/proc`),
   an orphaned `packages/cezar/src/ci-wait/mcp.ts`, or a QA server. Stop only a
   process whose cwd and argv you confirmed belong to that worktree, then retry.
8. Delete remaining local and remote branches only for merged PRs.

Done when `hsq worker list` shows the worker destroyed with no remaining
resources.
