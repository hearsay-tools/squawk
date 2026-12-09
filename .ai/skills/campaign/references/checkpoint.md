# Recovery checkpoint

Use this procedure when teardown requires preservation. The retained Squawk
result and bounded `diffSnapshot` are evidence, not a complete recovery copy.
Run each command block in Bash with `set -euo pipefail`; a failure stops the
procedure.

1. Confirm the worker is settled and no process is writing its worktree.
   Collect again if its revision or head changed. Set `worker` to the verified
   worktree path, `coordinator` to this worktree, and `sha` to the available
   collected `head.sha`. Require `git -C "$worker" rev-parse HEAD` to equal
   `sha`. Stop for an unavailable head or an unverified writer. Set `repo` to
   the Git directory that holds `sha`: `coordinator` for the worker, because a
   linked worktree shares its objects.
2. Create a new directory outside the worker worktree, under the coordinator's
   `.ai/qa/campaign/checkpoints/<worker-id>/<revision>/`. Set `checkpoint` to
   its absolute path, `prefix` to a unique
   `refs/campaign-checkpoints/<campaign-id>/<worker-id>/<revision>` and `ref`
   to `$prefix/head`. Require the directory and every ref under `prefix` to be
   new. Submodules or nested repositories with local work need separate
   checkpoints using this procedure before teardown can proceed. For each one,
   set `worker` and `repo` to the nested repository's own path and `sha` to its
   own `HEAD`: the coordinator
   does not hold its objects, so `git -C "$coordinator" update-ref` cannot name
   its commits. Its refs leave with the worktree, so its bundle is the recovery
   copy.
3. Inventory required reports, proof and artifacts from the collected result
   and campaign state. Write their worktree-relative paths, including required
   ignored files, in `$checkpoint/required.paths`, each entry ending with a
   NUL, the last one too; use an empty file when there are none. Expand directories to their files.
   Include symlinks themselves and any target bytes a required artifact needs.
   Review the list before copying; credentials
   stay in the environment. For required artifacts outside the worktree, make
   a separate archive from their source directory and apply the same inventory,
   copy and comparison checks below. A missing required artifact blocks teardown.

   ```bash
   test -z "$(git -C "$worker" ls-files -u)"
   git -C "$worker" ls-files --others --exclude-standard -z > "$checkpoint/untracked.paths"
   git -C "$worker" ls-files -v -z | { grep -z '^[a-z] ' || test $? -eq 1; } | cut -z -c3- > "$checkpoint/assume.paths"
   git -C "$worker" ls-files -v -z | { grep -z '^[sS] ' || test $? -eq 1; } | cut -z -c3- > "$checkpoint/skip.paths"
   cat "$checkpoint/untracked.paths" "$checkpoint/assume.paths" "$checkpoint/skip.paths" "$checkpoint/required.paths" > "$checkpoint/files.paths"
   ```

   A failed `ls-files -u` check means the index holds conflict stages, which no
   patch carries: stop, retain the worker and record the blocker. Resume the
   worker to resolve or commit the conflict, collect again and restart at
   step 1. `assume.paths` lists tracked files marked assume-unchanged
   (lowercase tag) and `skip.paths` those marked skip-worktree (`s` or `S`):
   no diff shows their edits, so the file copy holds them, and the restore
   sets the same flags again. `grep` exits 1 when it finds none; only that
   exit passes. Review the untracked inventory too. Expand directory
   entries to checked files before continuing; checkpoint nested repositories
   separately.
4. Save the exact commit, every commit only the reflog keeps, index changes,
   worktree changes and file copies. `hsq worker destroy` reports a
   reflog-only commit as `unreached`, and the head's ancestry does not hold
   it, so each one gets its own ref. Run these commands with failure stopping
   the procedure:

   ```bash
   git -C "$repo" update-ref "$ref" "$sha" ""
   { git -C "$worker" reflog --format=%H "cez/<id8>"; git -C "$worker" reflog --format=%H HEAD; } | sort -u > "$checkpoint/reflog.shas"
   : > "$checkpoint/unreached.shas"
   while read -r c; do
     git -C "$worker" merge-base --is-ancestor "$c" "$sha" && continue
     git -C "$repo" update-ref "$prefix/unreached/$c" "$c" ""
     printf '%s\n' "$c" >> "$checkpoint/unreached.shas"
   done < "$checkpoint/reflog.shas"
   git -C "$repo" bundle create "$checkpoint/head.bundle" --glob="$prefix/*"
   git -C "$worker" diff --binary --full-index --cached "$sha" -- > "$checkpoint/index.patch"
   git -C "$worker" diff --binary --full-index -- > "$checkpoint/worktree.patch"
   tar -C "$worker" --no-recursion --null --verbatim-files-from -T "$checkpoint/files.paths" -cf "$checkpoint/files.tar"
   ```

   For a nested repository, replace `cez/<id8>` with its checked-out branch,
   or drop that reflog when it has none. Keep the inventory files with the
   snapshot.
5. Verify recovery before recording success:

   ```bash
   test "$(git -C "$repo" rev-parse "$ref")" = "$sha"
   git -C "$repo" bundle verify "$checkpoint/head.bundle"
   tar -C "$worker" --compare -f "$checkpoint/files.tar"
   git init "$checkpoint/restore"
   git -C "$checkpoint/restore" fetch "$checkpoint/head.bundle" "$prefix/*:$prefix/*"
   while read -r c; do
     test "$(git -C "$checkpoint/restore" rev-parse "$prefix/unreached/$c")" = "$c"
   done < "$checkpoint/unreached.shas"
   git -C "$checkpoint/restore" checkout --detach "$sha"
   if test -s "$checkpoint/index.patch"; then
     git -C "$checkpoint/restore" apply --index "$checkpoint/index.patch"
   fi
   if test -s "$checkpoint/worktree.patch"; then
     git -C "$checkpoint/restore" apply "$checkpoint/worktree.patch"
   fi
   tar -C "$checkpoint/restore" -xf "$checkpoint/files.tar"
   xargs -0 -r git -C "$checkpoint/restore" update-index --assume-unchanged -- < "$checkpoint/assume.paths"
   xargs -0 -r git -C "$checkpoint/restore" update-index --skip-worktree -- < "$checkpoint/skip.paths"
   tar -C "$checkpoint/restore" --compare -f "$checkpoint/files.tar"
   ```

   Re-read the worker's head, both binary diffs, the untracked, assume-unchanged
   and skip-worktree inventories and the reflog list; require exact equality with `sha` and the
   saved files, and require `ls-files -u` to stay empty. Compare both restored diffs
   with the saved patches too. Verify every required artifact against its
   inventory and archive. Any mismatch or failed command stops checkout and
   destruction; retain the worker and record the blocker.
6. Record the worker id and collected revision, `sha`, `ref`, the unreached
   commits and their refs, absolute snapshot
   and inventory paths, verification results, and repair owner or explicit
   disposition in campaign state. Save and re-read that record before teardown.

Done when the saved record locates a verified recovery copy for every required
input: the head, every commit only the reflog keeps, the index and worktree
changes, and the files. Retain the ref and snapshots until the repair owner accepts the work or
the owner approves their disposition.
