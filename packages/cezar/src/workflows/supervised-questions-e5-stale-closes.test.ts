import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { describe } from 'vitest';
import { useWorkerQuestionsFixture } from './worker-questions.testkit.ts';
import { describeStaleAnswerMatrix } from './supervised-questions-e5-stale-matrix.testkit.ts';

sealTestRunners();

/** Stale queued answers end to end through `RunManager` (hearsay-tools/squawk#4779), part 2: the
 *  supersession, stop, deletion and restart-recovery closes. */
describe('E5 S5 stale queued question answers: supersession, stop, deletion and restart (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  describeStaleAnswerMatrix(['supersession', 'stop', 'deletion', 'restart-recovery']);
});
