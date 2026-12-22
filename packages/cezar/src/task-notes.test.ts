import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { beyondHandoffSeed, keepRetiredHandoff, provisionTaskNotes } from './task-notes.ts';

const ID = '11111111-1111-4111-8111-111111111111';
const TASK = 'Build the page\n\n## Scope\n\nOnly the page';
const HEADER = `# Handoff — A page\n\n**Task id:** ${ID}\n**Workflow:** quick-task\n**Branch:** cez/11111111\n**Worktree:** /w\n\n`;
const RECORDS = '<!-- cezar:records — cezar rewrites this block whole from its run store; edits here are replaced -->\n## Squawk records\n\n### Autosave\n\n- 2026-10-16T10:00:00.000Z — turn end: committed abc1234\n<!-- /cezar:records -->\n\n';
const seed = (records = '') => `${HEADER}${records}## Goal\n\n${TASK}\n\n## Progress log\n\n## Resume notes\n`;

let dataDir: string;
beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cez-task-notes-')));
  mkdirSync(join(dataDir, 'runs'));
});
afterEach(() => {
  chmodSync(join(dataDir, 'runs'), 0o700);
  rmSync(dataDir, { recursive: true, force: true });
});

describe('the notes folder of a task (hearsay-tools/squawk#5693)', () => {
  it('is made private beside the run history, and is kept by a later launch', () => {
    const notes = provisionTaskNotes(dataDir, ID)!;
    expect(notes).toBe(join(dataDir, 'runs', `${ID}-notes`));
    expect(statSync(notes).mode & 0o777).toBe(0o700);
    writeFileSync(join(notes, 'plan.md'), 'PLAN');
    expect(provisionTaskNotes(dataDir, ID)).toBe(notes);
    expect(readFileSync(join(notes, 'plan.md'), 'utf8')).toBe('PLAN');
  });

  it('is absent when it cannot be made: no data folder, a file in its place, or a link out of it', () => {
    expect(provisionTaskNotes(join(dataDir, 'missing'), ID)).toBeUndefined();
    const path = join(dataDir, 'runs', `${ID}-notes`);
    writeFileSync(path, 'a file');
    expect(provisionTaskNotes(dataDir, ID)).toBeUndefined();
    rmSync(path);
    const elsewhere = join(dataDir, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path);
    expect(provisionTaskNotes(dataDir, ID)).toBeUndefined();
  });

  // Root writes to a read-only folder.
  it.skipIf(process.getuid?.() === 0)('is absent on a read-only data folder, also when it was made before', () => {
    chmodSync(join(dataDir, 'runs'), 0o500);
    expect(provisionTaskNotes(dataDir, ID)).toBeUndefined();
    chmodSync(join(dataDir, 'runs'), 0o700);
    const notes = provisionTaskNotes(dataDir, ID)!;
    chmodSync(notes, 0o500);
    expect(provisionTaskNotes(dataDir, ID)).toBeUndefined();
    chmodSync(notes, 0o700);
  });
});

describe('what an agent wrote in a retired handoff file', () => {
  it.each<[string, string]>([
    ['the seed', seed()],
    ['the seed with CRLF endings', seed().replaceAll('\n', '\r\n')],
    ['the seed with the records of Squawk', seed(RECORDS)],
    ['the seed with the records moved to the end', `${seed()}\n${RECORDS}`],
    ['the seed of a task whose text changed since', seed().replace(TASK, 'Another task text')],
    ['the seed of a task without a branch', seed().replace('**Branch:** cez/11111111\n**Worktree:** /w\n', '')],
    ['an empty file', ''],
  ])('is nothing in %s', (_name, text) => {
    expect(beyondHandoffSeed(text, TASK)).toBe(false);
  });

  it.each<[string, string]>([
    ['a Progress log line', seed().replace('## Progress log\n', '## Progress log\n\n- 10:00 — tests pass\n')],
    ['a Resume note', `${seed()}Next: the tests.\n`],
    ['a heading of its own', `${seed()}\n## My findings\n`],
    ['a line above the goal', seed().replace('## Goal', 'Read this first.\n\n## Goal')],
    ['a line after the task text', seed().replace(TASK, `${TASK}\n\nThe API is done.`)],
    ['a file of its own', '# My notes\n\nThe API is done.\n'],
    ['a line after a records marker with no end', `${seed()}${RECORDS.split('\n')[0]}\nThe API is done.\n`],
  ])('is there with %s', (_name, text) => {
    expect(beyondHandoffSeed(text, TASK)).toBe(true);
  });
});

describe('the copy of a retired handoff file', () => {
  const TEXT = `${seed(RECORDS)}Next: the tests.\n`;
  const run = { id: ID, task: TASK };
  const original = () => join(dataDir, 'runs', `${ID}.handoff.md`);
  const keep = () => {
    const notes = provisionTaskNotes(dataDir, ID)!;
    return { kept: keepRetiredHandoff(dataDir, run, notes), files: readdirSync(notes), copy: join(notes, 'handoff.md') };
  };

  it('holds the whole file, and the original stays', () => {
    writeFileSync(original(), TEXT);
    const { kept, files, copy } = keep();
    expect(kept).toBe(true);
    expect(files).toEqual(['handoff.md']);
    expect(readFileSync(copy, 'utf8')).toBe(TEXT);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(readFileSync(original(), 'utf8')).toBe(TEXT);
  });

  it('is not made for a task without the file, or with only the seed', () => {
    expect(keep()).toMatchObject({ kept: false, files: [] });
    writeFileSync(original(), seed(RECORDS));
    expect(keep()).toMatchObject({ kept: false, files: [] });
  });

  it('is not made from something that is not a regular file, or that cannot be read', () => {
    writeFileSync(join(dataDir, 'secret'), 'SECRET\n');
    symlinkSync(join(dataDir, 'secret'), original());
    expect(keep()).toMatchObject({ kept: false, files: [] });
    rmSync(original());
    mkdirSync(original());
    expect(keep()).toMatchObject({ kept: false, files: [] });
  });

  it.skipIf(process.platform === 'win32')('is not made from a FIFO, and does not wait for its writer', () => {
    execFileSync('mkfifo', [original()]);
    expect(keep()).toMatchObject({ kept: false, files: [] });
  });

  // A crash before the rename leaves the temporary file, whole or in part.
  it('replaces the temporary file of an interrupted copy', () => {
    writeFileSync(original(), TEXT);
    writeFileSync(join(provisionTaskNotes(dataDir, ID)!, '.handoff.md.tmp'), TEXT.slice(0, 20));
    const { kept, files, copy } = keep();
    expect(kept).toBe(true);
    expect(files).toEqual(['handoff.md']);
    expect(readFileSync(copy, 'utf8')).toBe(TEXT);
  });

  it('is left as it is when it exists, and no temporary file stays beside it', () => {
    writeFileSync(original(), TEXT);
    const { copy } = keep();
    writeFileSync(copy, 'Edited since.\n');
    writeFileSync(join(dataDir, 'runs', `${ID}-notes`, '.handoff.md.tmp'), 'part');
    expect(keep()).toMatchObject({ kept: true, files: ['handoff.md'] });
    expect(readFileSync(copy, 'utf8')).toBe('Edited since.\n');
    expect(existsSync(original())).toBe(true);
  });
});
