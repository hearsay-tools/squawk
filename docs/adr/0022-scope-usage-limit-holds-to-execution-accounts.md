# Scope usage-limit holds to the executing account

A provider limit closes an account, not just one task. When the account's runner names quota
pools (`RunnerModelData.quotaPool`), the limit closes only the pool of the model that met it, and
holds only queued work that draws on that pool or on an unknown pool (hearsay-tools/squawk#4343).
Derive holds from durable records and share them through the workspace semaphore. Resolve the executing step or continuation
account before using the run-level fallback, so mixed-runner workflows do not block the
wrong provider or login.

Launch and the queue select a turn's model through one synchronous rule, `turnModel`
(hearsay-tools/squawk#5894). The queue applies it to every agent step the run can take
(`queuedTurnModels`), so a start cursor or a Continue on an earlier step cannot name a model that
the queue did not count. A record without its workflow, or a turn on the runner's default model, has
an unknown pool, and every pool hold on its account blocks it.

## Consequences

A future reset deadline blocks fresh work and resumes on that account, or on that pool. An in-flight resume
blocks fresh work but permits other resumes, avoiding a mutual hold with no future wake.
Reconcile timers from records on pump and recovery; disabling automatic resume retires durable
appointments too. Expired, archived or spent appointments must not become permanent holds.

A watchdog repairs queued records missing their process-local jobs. It only challenges an idle
queue when no running work or real future appointment explains the pause, then uses ordinary
capacity rules. It is a fallback for lost wakeups, not a second scheduler.

Implementation: [execution-account.ts](../../packages/cezar/src/workflows/execution-account.ts), [runner-registry.ts](../../packages/cezar/src/core/runner-registry.ts), [run-scheduling.ts](../../packages/cezar/src/workflows/run-scheduling.ts), [turn-models.ts](../../packages/cezar/src/workflows/turn-models.ts), [launch-read-resolver.ts](../../packages/cezar/src/workflows/run/launch-read-resolver.ts), [run-line.ts](../../packages/cezar/src/workflows/run/run-line.ts), [auto-resume.ts](../../packages/cezar/src/workflows/run/auto-resume.ts), [run.ts](../../packages/cezar/src/workflows/run.ts), [semaphore.ts](../../packages/cezar/src/workspace/semaphore.ts).

Coverage: [execution-account.test.ts](../../packages/cezar/src/workflows/execution-account.test.ts), [execution-account-engine.test.ts](../../packages/cezar/src/workflows/execution-account-engine.test.ts), [auto-resume.test.ts](../../packages/cezar/src/workflows/auto-resume.test.ts), [run-scheduling.test.ts](../../packages/cezar/src/workflows/run-scheduling.test.ts), [launch-read-resolver.test.ts](../../packages/cezar/src/workflows/run/launch-read-resolver.test.ts).
