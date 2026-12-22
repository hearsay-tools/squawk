/**
 * Zero-dependency attention, task state and webhook trigger constants shared across contract schemas,
 * the server, and the cockpit.
 *
 * No runtime imports, so a consumer of these constants loads no attention classifier or
 * schema graph (hearsay-tools/squawk#5049).
 */

/**
 * The attention priority ladder, highest first (spec: permission > error > waiting/review >
 * running > unseen). `rank` is exported because it *is* the contract — a table test asserts the
 * order rather than trusting the if-chain in `attention.ts` to be read correctly.
 */
export const ATTENTION_RANK = {
  permission: 0,
  error: 1,
  waiting: 2,
  running: 3,
  unseen: 4,
  none: 5,
} as const;

export type AttentionBucket = keyof typeof ATTENTION_RANK;
export const ATTENTION_BUCKETS = ['permission', 'error', 'waiting', 'running', 'unseen', 'none'] as const satisfies readonly AttentionBucket[];

/**
 * One id per rung of the ladder (spec 2026-10-17-unified-waits, "Status and display"), in its
 * order (hearsay-tools/cezarion#1496). A rung's label is copy and can carry a count; a reader that
 * decides something reads the id. Rung 8 has an id per PR target (merge since
 * hearsay-tools/cezarion#1425) and the process rung sits between CI and timer
 * (hearsay-tools/cezarion#1446). Native subagents a turn left running sit right after workers
 * (hearsay-tools/cezarion#2431). `unseen` is reserved: `isUnseen` never matches.
 */
export const ATTENTION_RUNGS = [
  'needs-permission',
  'failed',
  'needs-you',
  'needs-review',
  'running',
  'usage-limit',
  'waiting-on-workers',
  'waiting-on-subagents',
  'waiting-for-ci',
  'waiting-for-merge',
  'waiting-for-feedback',
  'waiting-for-command',
  'monitoring',
  'waiting-for-capacity',
  'queued',
  'done',
  'cancelled',
  'unseen',
] as const;

export type AttentionRung = (typeof ATTENTION_RUNGS)[number];

/**
 * The states a task can be in (hearsay-tools/cezarion#1356), named as the cockpit names them.
 * `waiting-other` is every wait kind without a state of its own, including kinds added later.
 */
export const TASK_STATES = [
  'needs-you',
  'failed',
  'done',
  'cancelled',
  'running',
  'waiting-workers',
  'waiting-ci',
  'waiting-timer',
  'waiting-other',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

/**
 * A project's webhook can send a delivery for every task state. A change that gives a wait kind its
 * own state adds that state, by config migration, to every stored list holding `waiting-other`.
 */
export const WEBHOOK_TRIGGERS = TASK_STATES;
export type WebhookTrigger = TaskState;

/** What a webhook with no stored `triggers` sends: the states that end a task or need a person. */
export const DEFAULT_WEBHOOK_TRIGGERS: readonly WebhookTrigger[] = ['needs-you', 'failed', 'done', 'cancelled'];
