import { accessSync, constants, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDataDir } from './legacy-runs.ts';
import { provisionTaskFileDirectory } from './task-files/store.ts';

/**
 * A task's notes folder, `<data dir>/runs/<id>-notes`: files that a later session of the same task
 * would need (`.ai/specs/2026-12-22-retire-the-handoff-journal.md` §2). Squawk hands it to the
 * session as `HSQ_TASK_DIR` and lists its files in the task's brief. It never reads them.
 */
const NOTES_KIND = { folderSuffix: 'notes' } as const;

/** The copy of a retired handoff file, inside the notes folder. */
const RETIRED_HANDOFF_COPY = 'handoff.md';
const RETIRED_HANDOFF_TEMP = '.handoff.md.tmp';

/** The task's notes folder, created when missing; undefined when no session could write to it. */
export function provisionTaskNotes(dataDir: string, runId: string): string | undefined {
  const directory = provisionTaskFileDirectory(NOTES_KIND, dataDir, runId);
  if (!directory) return undefined;
  try {
    accessSync(directory, constants.W_OK);
    return directory;
  } catch {
    return undefined;
  }
}

const RECORDS_BEGIN = '<!-- cezar:records — cezar rewrites this block whole from its run store; edits here are replaced -->';
const RECORDS_END = '<!-- /cezar:records -->';
/** The lines that Squawk wrote above `## Goal`. */
const SEEDED_HEADER = /^(?:# Handoff — .*|\*\*(?:Task id|Workflow|Branch|Worktree):\*\* .*)$/;
const SEEDED_HEADINGS = new Set(['## Progress log', '## Resume notes']);

/** `lines` without each block that Squawk wrote from its own records. A begin marker with no end marker is one line. */
function withoutRecords(lines: readonly string[]): string[] {
  const kept: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    if (lines[at] !== RECORDS_BEGIN) { kept.push(lines[at]!); continue; }
    const end = lines.indexOf(RECORDS_END, at + 1);
    if (end >= 0) at = end;
  }
  return kept;
}

/** The line after the seeded goal that starts at `start`. A goal that no longer reads as the task ends at the next heading. */
function goalEnd(lines: readonly string[], start: number, task: string): number {
  const goal = task.trim().split(/\r?\n/);
  if (goal.every((line, index) => lines[start + 2 + index] === line)) return start + 2 + goal.length;
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return next < 0 ? lines.length : next;
}

/** Whether a retired handoff file holds a line that Squawk did not seed or record. */
export function beyondHandoffSeed(text: string, task: string): boolean {
  const lines = withoutRecords(text.split(/\r?\n/));
  const goal = lines.indexOf('## Goal');
  const header = goal < 0 ? [] : lines.slice(0, goal);
  const rest = goal < 0 ? lines : lines.slice(goalEnd(lines, goal, task));
  return header.some(line => line.trim() !== '' && !SEEDED_HEADER.test(line))
    || rest.some(line => line.trim() !== '' && !SEEDED_HEADINGS.has(line.trimEnd()));
}

/**
 * Keep what an agent wrote in the retired handoff file (§5 of the spec): copy a file that goes
 * beyond its seed to `handoff.md` in `notes`. Returns whether the folder holds that copy.
 */
export function keepRetiredHandoff(dataDir: string, run: { id: string; task: string }, notes: string): boolean {
  const copy = join(notes, RETIRED_HANDOFF_COPY);
  const temp = join(notes, RETIRED_HANDOFF_TEMP);
  try {
    const file = join(runDataDir(dataDir, run.id), 'runs', `${run.id}.handoff.md`);
    // The agent owned the file. A FIFO there would block the launch, and a link can name any file.
    if (!lstatSync(file).isFile()) return false;
    const bytes = readFileSync(file);
    if (!beyondHandoffSeed(bytes.toString('utf8'), run.task)) return false;
    rmSync(temp, { force: true });
    if (exists(copy)) return true;
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
    renameSync(temp, copy);
    return true;
  } catch {
    return false;
  }
}

function exists(path: string): boolean {
  try { accessSync(path); return true; } catch { return false; }
}
