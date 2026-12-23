import './boot.testkit.ts';
import '../../built-in-run-slots.testkit.ts';
import '../../core-registries.testkit.ts';
import type { Home } from '../../home/home.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { openTestRunStore } from '../../runs/run-store-open.testkit.ts';
import { fakeRunManager, type FakeRunManager } from '../../server/fake-run-manager.testkit.ts';
import { registerRunner } from '../../core/runner-registry.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { copyGitTemplate } from '../../git-fixture.testkit.ts';
import type { RunStore, RunRecord } from '../../runs/store.ts';
import { CredentialRegistry, type Caller } from '../../core/session-credentials.ts';
import type { TaskCleanupFactory } from '../../workspaces/task-cleanup.ts';
import { TaskSessionClient } from '../../server/task-session-client.testkit.ts';

export function copyConversationRepository(destination: string): string {
  return copyGitTemplate(destination);
}

registerRunner(claudeRunner);

export function fixture(cleanup?: TaskCleanupFactory, home: Home = testHome()): {
  root: string; sha: string; store: RunStore; manager: FakeRunManager; parent: RunRecord;
  credentials: CredentialRegistry; caller: Caller; token: string; service: TaskSessionClient;
  close(): Promise<void>;
} {
  const root = mkdtempSync(join(tmpdir(), 'cez-conversations-service-'));
  const sha = copyConversationRepository(root);
  const store = openTestRunStore(join(root, '.ai/squawk'), { keepLive: true });
  const manager = fakeRunManager(store, root, home);
  const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', runner: 'claude', model: 'opus', effort: 'high', steps: [] });
  setRunStatus(store, parent.id, RUN_STATUS.running, {
    worktreePath: root,
    delegation: { role: 'root', permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'], receipts: [] },
  });
  const credentials = new CredentialRegistry();
  const token = credentials.issue('project', parent.id, randomUUID());
  const caller = credentials.authenticate(token)!;
  vi.spyOn(manager, 'delegationExecutionSettings').mockReturnValue({
    cwd: root, runner: 'claude', model: 'opus', effort: 'high', agentProfile: 'default',
    accountBinding: { provider: 'claude', profileId: 'default', homePath: root, claudeLayout: { kind: 'relocated' } },
  });
  const service = new TaskSessionClient(cleanup);
  const unregister = service.registerProject({ home, id: 'project', root, store, manager });
  return {
    root, sha, store, manager, parent, credentials, caller, token, service,
    async close() {
      unregister();
      credentials.close();
      for (const id of store.queries.listWorkerIds()) if (manager.isActive(id)) manager.cancel(id);
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
