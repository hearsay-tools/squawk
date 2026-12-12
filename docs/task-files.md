# Reviewing task files

File links in task messages open the Files tab at the selected file, rather than
navigating to a host path under the cockpit URL. The selection stays in the URL,
so bookmarks and browser Back work. This works with local and remote cockpits.

## Publish a snapshot

For a deliverable outside the project, an agent must explicitly publish a snapshot:

```sh
hsq artifact publish /tmp/decision.md
hsq artifact publish --key release-checklist /tmp/release-v2.html
```

Squawk supplies the bundled command and task context to agent sessions automatically
(`HSQ_TASK_ID` (`CEZ_TASK_ID` fallback) and `HSQ_ARTIFACTS_DIR` (`CEZ_ARTIFACTS_DIR` fallback); do not configure these yourself).

`hsq artifact publish` returns JSON with a Markdown link for the agent to share. When the owning project
is registered, the link keeps that project when copied or opened from another
project. If ownership cannot be discovered, publication keeps the legacy task link.

## Review reports and versions

The Files tab also lists published artifacts. It previews text, Markdown and raster
images; other formats can be downloaded. Published HTML links in assistant replies also
show report cards. **Read report** opens the sandboxed reader beside the conversation
on wide screens, in the main area on medium screens, and full screen on phones.
Back returns to the source card. Unopened cards fetch metadata only.
Report scripts never execute, and embedded images in Markdown documents do not load
automatically.

Snapshots do not change when the original file changes. Publishing the same resolved path again—or passing the same `--key <key>` across different paths—creates a new immutable snapshot under one artifact group. HTML report groups share one task report tab (opening the latest version) and one Reports shelf row with a version count; older snapshot links stay viewable inside that tab with a version switcher and a one-click jump to the latest version. The Files tab groups both HTML and non-HTML artifacts with expandable version history and a version switcher for non-HTML previews. Snapshots survive worktree
removal and are removed with task history, including normal history retention.
Publication is limited to 10 MiB per file, 64 snapshots and 64 MiB per task; reaching
a limit refuses the new publication without evicting earlier files. There is no
arbitrary host-file reader or automatic collection of mentioned paths. Publish
only intended review material, never credentials or unrelated private files.

## Long commands

An agent starts a long command, such as a benchmark or a full test run, with `hsq job start`:

```sh
hsq job start bench -- npm run benchmark
hsq job status bench
```

`hsq job start` returns JSON with `pid`, `log` and `exitFile`. The job keeps running
after the agent's shell call, turn and session end. A second start with the same
name is refused while the job runs. To wait for the result, pass `pid` and the
printed `exitFile` as `pid` and `exit_file` to `squawk_wait` with `kind: "process"`.

By default, the log and exit-code file are in the task's temporary directory.
Squawk keeps it across restarts while the task is live. A deep checkout can
force a fallback to a `cez-agent-…` directory in system temporary storage,
which a reboot can clear.

When a task ends with no job running, Squawk can remove that directory. A job
still running there keeps it past that task end. Once no job runs there, a
later task end, archive, Squawk startup or task-history deletion can remove it.
For files you need to keep, pass `--dir` with a directory you manage. The
process wait also accepts the `exitFile` in that directory.
