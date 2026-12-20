import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RunFinish, type RunFinishFacade, type RunFinishPeers } from './run/run-finish.ts';
import type { RunModuleContext } from './run/types.ts';
import { TrackedWork } from './run/tracked-work.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixture } from '../features/workers/service.testkit.ts';
import { noRunners } from '../core/runners-under-test.testkit.ts';

sealTestRunners();

function unused<T extends object>(name: string, values: Partial<T> = {}): T {
  return new Proxy(values, { get(target, key) {
    if (key in target) return Reflect.get(target, key);
    throw new Error(`unused collaborator ${name}.${String(key)}`);
  } }) as T;
}

describe('unanswered worker question completion guidance', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each([1, 100])('teaches usable message commands for %i questions without a live session', count => {
    const questions = Array.from({ length: count }, (_, index) => ({ workerId: randomUUID(), messageId: randomUUID(), askSeq: index + 1 }));
    const asked = vi.fn(() => questions);
    const context: RunModuleContext = { createRunner: noRunners, home: testHome(), store: f.store, repoRoot: f.root, dataDir: join(f.root, '.ai/squawk'),
      work: new TrackedWork(), semaphore: new WorkspaceSemaphore({ home: testHome() }), disposed: () => false };
    const finish = new RunFinish(
      context,
      unused<RunFinishFacade>('finishFacade', { active: new Map() }),
      unused<RunFinishPeers>('finishPeers', {
        workerQuestions: unused<RunFinishPeers['workerQuestions']>('workerQuestions', { unansweredQuestions: asked }),
        workerExecutions: unused<RunFinishPeers['workerExecutions']>('workerExecutions', { has: () => false }),
      }),
    );
    const gate = finish.completionRefusal(f.parent.id)!;
    expect(asked).toHaveBeenCalledWith(f.parent.id);
    expect(gate.code).toBe('worker_questions');
    expect(gate.message).toContain('hsq message reply');
    if (count === 1) {
      expect(gate.message).toContain(`hsq message reply ${questions[0]!.workerId}`);
      expect(gate.message).toContain(`--request-id ${questions[0]!.messageId}`);
    } else {
      expect(gate.message).toContain('hsq message inbox');
      expect(gate.message).toContain('--request-id <question-id>');
    }
  });
});
