import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setRunStatus, readPersistedText } from '../runs/run-store.testkit.ts';

import { createGithubDriver } from '../features/github/github.ts';
import { githubProjectForge } from '../features/github/forge-fixture.testkit.ts';
const discoverRepoHandle = vi.fn();
const projectForge = githubProjectForge((root) => ({ ...createGithubDriver(root, null), discoverRepository: (signal?: AbortSignal) => discoverRepoHandle(root, signal) }));

import { ProjectContexts } from './project-context.ts';
import type { RepoHandleDiscovery } from '../features/github/github.ts';
import { createRunner } from '../core/runner-registry.ts';
import { createFakeRunManager } from './fake-run-manager.testkit.ts';

sealTestRunners(claudeRunner);

const handle = { owner: 'acme', name: 'service' };
const foreignPr = 'https://github.com/other/repo/pull/42';

describe('project repository discovery lifetime', () => {
  let root: string;
  let contexts: ProjectContexts;

  afterEach(() => {
    contexts?.disposeAll();
    if (root) rmSync(root, { recursive: true, force: true });
    discoverRepoHandle.mockReset();
  });

  it.each(['dispose', 'disposeAll'] as const)(
    '%s prevents a late lookup from overwriting a reopened project',
    async (dispose) => {
      root = mkdtempSync(join(tmpdir(), 'cez-ctx-repo-lifetime-'));
      let release!: (value: RepoHandleDiscovery) => void;
      discoverRepoHandle.mockReturnValueOnce(new Promise<RepoHandleDiscovery>((resolve) => { release = resolve; }));
      discoverRepoHandle.mockResolvedValue({ status: 'resolved', handle });
      contexts = new ProjectContexts({ createRunner, createManager: createFakeRunManager, home: testHome(),
        projectForge,
        listProjects: async () => [{ id: 'project', root, status: 'not-git' }],
      });
      // Context construction must finish while the first lookup is still pending.
      const old = await contexts.context('project');
      const task = old.store.createRun({ title: 'old title', workflow: 'w', task: 'research', steps: [] });
      setRunStatus(old.store, task.id, RUN_STATUS.done, { referencedPullRequestUrl: foreignPr });
      if (dispose === 'dispose') contexts.dispose('project');
      else contexts.disposeAll();

      const current = await contexts.context('project');
      // The new context still discovers its repository and repairs old references.
      // bound: the discovery settles in a few microtasks; the default waitFor timeout only ends a hang.
      await vi.waitFor(() => expect(current.store.getRun(task.id)?.referencedPullRequestUrl).toBeUndefined());
      current.store.updateRun(task.id, { title: 'updated by current context' });
      const added = current.store.createRun({ title: 'new task', workflow: 'w', task: 'new task', steps: [] });
      setRunStatus(current.store, added.id, RUN_STATUS.done);
      current.store.persistence.flush();
      const beforeLateLookup = readPersistedText(current.dataDir);

      release({ status: 'resolved', handle });
      await new Promise((resolve) => setImmediate(resolve));

      expect(readPersistedText(current.dataDir)).toBe(beforeLateLookup);
      expect(old.store.getRun(task.id)?.referencedPullRequestUrl).toBe(foreignPr);
    },
  );
});
