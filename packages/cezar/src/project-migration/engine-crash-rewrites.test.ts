import './legacy-layout.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { reportsIndex } from '../../../../plugins/reports/src/reports-index.ts';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OwnedWorkerWorkspace } from '@open-mercato/cezar-contract';
import { createRunner } from '../core/runner-registry.ts';
import { removeOwnedWorkspace } from '../workspaces/workspace-removal.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { RunDatabase, RUNS_DB_FILE } from '../runs/run-database.ts';
import { CockpitOwnership, ProjectMigrationFencedError, projectAdmissionRefusal } from '../server/cockpit-ownership.ts';
import { ProjectContexts } from '../server/project-context.ts';
import { migrateProject, resumeProjectMigration } from './engine.ts';
import { Crash, crashAt, crashThenRecover, disposers, fence, beforeRepair, moved, owners, recordedMigration, rows, TIMEOUT } from './engine.testkit.ts';
import { readProjectMigrationJournal } from './journal.ts';
import { projectSnapshot, removeMigrationProject, TASK, WORKER, type MigrationProject } from './project-migration.testkit.ts';
import { createFakeRunManager } from '../server/fake-run-manager.testkit.ts';

sealTestRunners(claudeRunner);

/** Crash recovery of the project migration engine from its repair on (hearsay-tools/cezarion#3088): a
 *  crash at every fault point of the worktree repair, the receipts, the run store and the run files,
 *  a failed run-store transaction, and the journal's admission block, each resumed under a new fence. */

/** A real cleanup checkpoint: the removal stops right after writing it, with the worktree in place. */
async function checkpoint(root: string, workspace: OwnedWorkerWorkspace): Promise<void> {
  await removeOwnedWorkspace(root, workspace, undefined, async () => { throw new Error('stopped after the checkpoint'); }).catch(() => undefined);
}

describe('crash recovery from the repair on', { timeout: TIMEOUT }, () => {
  let project: MigrationProject;
  let reference: Record<string, string>;
  let points: string[] = [];
  beforeAll(async () => { ({ project, points, reference } = await recordedMigration(checkpoint)); }, TIMEOUT);
  afterAll(() => { if (project) removeMigrationProject(project); });

  it('completes the same result with no duplicate rewrite after a crash at any fault point of the repair, receipt, run-store and run-file steps', async () => {
    const own = points.filter(point => !beforeRepair(point));
    expect(own.length).toBeGreaterThan(10);
    for (const point of own) {
      await crashThenRecover(project, point);
      // Same files, Git metadata, receipts, rows, revisions and commit sequence: no rewrite ran twice.
      expect(projectSnapshot(project), point).toEqual(reference);
    }
  });

  it('rolls back every row when the one run-store transaction fails, and a resume finishes it', async () => {
    project.restore();
    const original = rows(join(project.dataDir, RUNS_DB_FILE));
    const held = await fence(project);
    await expect(migrateProject({ repoRoot: project.root, fence: held, fault: crashAt('run-store:commit') })).rejects.toThrow('run-store:commit');
    held.release();
    expect(rows(join(project.newDir, RUNS_DB_FILE))).toEqual(original);
    expect(readProjectMigrationJournal(join(project.root, '.ai/squawk-migration.json'))?.done).toEqual(['lock-worktrees', 'move', 'repair-worktrees', 'receipts']);
    const recovery = await fence(project);
    try { await resumeProjectMigration({ repoRoot: project.root, fence: recovery }); } finally { recovery.release(); }
    expect(projectSnapshot(project)).toEqual(reference);
  });

  const admissionKey = `maintenance-admission:${TASK}`;
  function seedAdmission(stale = false) {
    project.restore();
    const db = RunDatabase.open(join(project.dataDir, RUNS_DB_FILE));
    try {
      const marker = { acceptance: 'before-move', sequence: 12, priorLive: true, boundary: 'active', rowRevision: db.revisionOf(TASK)! + Number(stale) };
      db.transaction({ upserts: [], deletes: [], meta: { [admissionKey]: JSON.stringify(marker), 'maintenance-admission-sequence': '12' } });
      return marker;
    } finally { db.close(); }
  }

  it('preserves exact admission order through rollback, replay and reopening a moved project', async () => {
    const marker = seedAdmission();
    const held = await fence(project);
    try {
      await expect(migrateProject({ repoRoot: project.root, fence: held, fault: crashAt('run-store:commit') })).rejects.toThrow('run-store:commit');
    } finally { held.release(); }
    const path = join(project.newDir, RUNS_DB_FILE);
    const rollback = RunDatabase.openReadOnly(path)!;
    try {
      expect(rollback.revisionOf(TASK)).toBe(marker.rowRevision);
      expect(JSON.parse(rollback.getMeta(admissionKey)!)).toEqual(marker);
    } finally { rollback.close(); }
    const retry = await fence(project);
    try { await expect(resumeProjectMigration({ repoRoot: project.root, fence: retry, fault: crashAt('run-store:after') })).rejects.toThrow(Crash); }
    finally { retry.release(); }
    const movedRevision = rows(path).find(row => row.id === TASK)!.revision;
    expect(movedRevision).toBeGreaterThan(marker.rowRevision);
    const resume = await fence(project);
    try { await resumeProjectMigration({ repoRoot: project.root, fence: resume }); } finally { resume.release(); }
    expect(rows(path).find(row => row.id === TASK)!.revision).toBe(movedRevision);
    const store = RunStore.open(project.newDir);
    try {
      expect(store.maintenance.admissionOrder(TASK)).toEqual({ ...marker, rowRevision: store.persistence.artifactSource().db!.revisionOf(TASK) });
      expect(store.maintenance.admissionOrder(WORKER)).toBeUndefined();
      expect(store.getRun(TASK)?.worktreePath).toBe(moved(project, project.taskPath));
    } finally { store.close(); }
  });

  it('refuses a stale admission marker instead of making it current during a project move', async () => {
    const marker = seedAdmission(true);
    const held = await fence(project);
    try { await expect(migrateProject({ repoRoot: project.root, fence: held })).rejects.toThrow(/stale run admission metadata/i); }
    finally { held.release(); }
    const db = RunDatabase.openReadOnly(join(project.newDir, RUNS_DB_FILE))!;
    try {
      expect(db.revisionOf(TASK)).toBe(marker.rowRevision - 1);
      expect(JSON.parse(db.getMeta(admissionKey)!)).toEqual(marker);
    } finally { db.close(); }
  });

  // hearsay-tools/squawk#5693: a journal that an older build wrote names the worktree line of a handoff file.
  it.each(['present', 'gone'])('resumes an older journal whose retired handoff file is %s', async state => {
    project.restore();
    const crashed = await fence(project);
    await expect(migrateProject({ repoRoot: project.root, fence: crashed, fault: crashAt('run-store:after') })).rejects.toThrow(Crash);
    crashed.release();
    const file = join(project.newDir, 'runs', `${TASK}.handoff.md`);
    const path = join(project.root, '.ai/squawk-migration.json');
    const journal = JSON.parse(readFileSync(path, 'utf8'));
    journal.rewrites.push({ kind: 'handoff', file, from: project.taskPath, to: moved(project, project.taskPath) });
    writeFileSync(path, JSON.stringify(journal));
    const before = readFileSync(file, 'utf8');
    if (state === 'gone') rmSync(file);

    const recovery = await fence(project);
    try {
      expect((await resumeProjectMigration({ repoRoot: project.root, fence: recovery }))?.resumed).toBe(true);
    } finally { recovery.release(); }

    expect(existsSync(path)).toBe(false);
    if (state === 'gone') expect(existsSync(file)).toBe(false);
    else expect(readFileSync(file, 'utf8')).toBe(before.replace(`**Worktree:** ${project.taskPath}\n`, `**Worktree:** ${moved(project, project.taskPath)}\n`));
  });

  it('keeps ordinary project reads out while a journal is unfinished, and a lazy build finishes it before reading', async () => {
    project.restore();
    const crashed = await fence(project);
    await expect(migrateProject({ repoRoot: project.root, fence: crashed, fault: crashAt('receipts:after') })).rejects.toThrow(Crash);
    crashed.release();
    const ownership = new CockpitOwnership();
    owners.push(ownership);
    const contexts = new ProjectContexts({ createRunner, createManager: createFakeRunManager, home: testHome(), ownership,
      listProjects: async () => [{ id: 'p', root: project.root, status: 'not-git' as const }] });
    disposers.push(() => contexts.disposeAll());
    await expect(ownership.acquire(project.newDir)).rejects.toBeInstanceOf(ProjectMigrationFencedError);
    expect(projectAdmissionRefusal(project.newDir)?.reason).toBe('journal');
    // Early recovery (hearsay-tools/cezarion#3089): the build finishes the journal first.
    const context = await contexts.context('p');
    expect(projectAdmissionRefusal(project.newDir)).toBeUndefined();
    await reportsIndex(context.store).idle();
    expect(context.store.getRun(TASK)?.worktreePath).toBe(moved(project, project.taskPath));
    expect(existsSync(join(project.dataDir, RUNS_DB_FILE))).toBe(false);
  });
});
