import { z, type ForgeMergeMethod, type ForgePrMergeState } from '@hearsay-tools/squawk/plugin';
import type { GithubPrCheck } from '@hearsay-tools/squawk/plugin/contract/github';
import type { GithubMergeRequirements } from './github-merge-requirements.ts';
import { supersedingRun, type CheckRun } from './github-superseded-checks.ts';

const mergeCheckSchema = z.object({
  name: z.string().optional(),
  workflowName: z.string().nullish(),
  startedAt: z.string().nullish(),
  context: z.string().optional(),
  targetUrl: z.string().nullish(),
  state: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  detailsUrl: z.string().nullish(),
});
export const mergePrSchema = z.object({
  id: z.string().optional(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  mergedAt: z.unknown().optional(),
  isDraft: z.boolean().default(false),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  mergeable: z.string().nullish(),
  mergeStateStatus: z.string().nullish(),
  reviewDecision: z.string().nullish(),
  statusCheckRollup: z.array(mergeCheckSchema).nullish(),
  isInMergeQueue: z.boolean().optional(),
  autoMergeRequest: z.unknown().nullish(),
  mergeQueueEvicted: z.boolean().optional(),
});
const repoMergePolicySchema = z.object({
  allow_merge_commit: z.boolean().default(false),
  allow_squash_merge: z.boolean().default(false),
  allow_rebase_merge: z.boolean().default(false),
  allow_auto_merge: z.boolean().optional(),
  merge_commit_title: z.string().nullish(),
  squash_merge_commit_title: z.string().nullish(),
});

type MergeCheck = z.infer<typeof mergeCheckSchema>;
type MergePr = z.infer<typeof mergePrSchema>;
type MergePolicy = z.infer<typeof repoMergePolicySchema>;
type MergeEligibility = {
  eligibility: ForgePrMergeState['eligibility'];
  blockers: ForgePrMergeState['blockers'];
};
type MergeEligibilityInput = {
  state: ForgePrMergeState['state'];
  isDraft: boolean;
  mergeable: ForgePrMergeState['mergeable'];
  mergeStateStatus: string | null | undefined;
  checks: GithubPrCheck[];
  reviewDecision: ForgePrMergeState['reviewDecision'];
  requirements: GithubMergeRequirements;
  methods: ForgeMergeMethod[];
};

function mergeCheckState(check: MergeCheck): GithubPrCheck['state'] {
  const value = (check.conclusion || check.state || check.status || '').toUpperCase();
  if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(value)) return 'passing';
  if (['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED'].includes(value)) return 'failing';
  if (['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', 'REQUESTED'].includes(value)) return 'pending';
  return 'unknown';
}

function mergePrLifecycleState(pr: MergePr): ForgePrMergeState['state'] {
  return pr.state.toUpperCase() === 'MERGED' ? 'merged' : pr.state.toUpperCase() === 'CLOSED' ? 'closed' : 'open';
}

function mergePrMergeable(pr: MergePr): ForgePrMergeState['mergeable'] {
  return pr.mergeable?.toUpperCase() === 'MERGEABLE'
    ? 'mergeable'
    : pr.mergeable?.toUpperCase() === 'CONFLICTING'
      ? 'conflicting'
      : 'unknown';
}

function mergePrReviewDecision(
  pr: MergePr,
  requirements: GithubMergeRequirements,
): ForgePrMergeState['reviewDecision'] {
  return pr.reviewDecision?.toUpperCase() === 'APPROVED'
    ? 'approved'
    : pr.reviewDecision?.toUpperCase() === 'CHANGES_REQUESTED'
      ? 'changes-requested'
      : pr.reviewDecision?.toUpperCase() === 'REVIEW_REQUIRED'
        ? 'review-required'
        : !pr.reviewDecision?.trim() && requirements.readable && requirements.requiredApprovingReviews === 0
          ? 'not-required'
          : 'unknown';
}

function mergePrCheckRow(check: MergeCheck, requirements: GithubMergeRequirements): GithubPrCheck {
  const name = check.name ?? check.context ?? 'Check';
  const url = check.detailsUrl ?? check.targetUrl;
  return {
    name,
    state: mergeCheckState(check),
    required: requirements.readable ? requirements.requiredChecks.includes(name) : null,
    ...(url?.startsWith('https://') || url?.startsWith('http://') ? { url } : {}),
  };
}

function isCancelled(check: MergeCheck): boolean {
  return (check.conclusion || check.state || check.status || '').toUpperCase() === 'CANCELLED';
}

function mergeCheckRun(check: MergeCheck): CheckRun {
  return { name: check.name ?? '', workflow: check.workflowName ?? '', startedAt: check.startedAt ?? '', cancelled: isCancelled(check),
    status: check.status ?? check.state ?? '', conclusion: check.conclusion ?? '', link: check.detailsUrl ?? check.targetUrl ?? '' };
}

/** The rollup entry a replacing run shows in place of a cancelled one. */
function replacementCheck(run: CheckRun): MergeCheck {
  return { name: run.name, workflowName: run.workflow, startedAt: run.startedAt, status: run.status, conclusion: run.conclusion, ...(run.link ? { detailsUrl: run.link } : {}) };
}

/** The names of the rollup's cancelled runs; the head's other runs of these names can replace them. */
export function rollupCancelledNames(rollup: readonly MergeCheck[] | null | undefined): string[] {
  return [...new Set((rollup ?? []).filter((check) => isCancelled(check) && check.workflowName).flatMap((check) => check.name ? [check.name] : []))];
}

function mergePrChecks(pr: MergePr, requirements: GithubMergeRequirements, extraRuns: readonly CheckRun[]): GithubPrCheck[] {
  const rollup = pr.statusCheckRollup ?? [];
  // A cancelled run that a later run of its check and workflow replaced, such as a `cancel-in-progress`
  // run, stays on the head (hearsay-tools/squawk#5289). The rollup omits some runs, so `extraRuns` joins it.
  // A replacement already in the rollup drops the cancelled entry; one only `extraRuns` shows takes its place.
  const rollupRuns = new Map(rollup.map((check): [MergeCheck, CheckRun] => [check, mergeCheckRun(check)]));
  const fromRollup = new Set(rollupRuns.values());
  const runs = [...fromRollup, ...extraRuns];
  const checks: GithubPrCheck[] = rollup.flatMap((check) => {
    const replacement = supersedingRun(rollupRuns.get(check)!, runs);
    if (!replacement) return [mergePrCheckRow(check, requirements)];
    return fromRollup.has(replacement) ? [] : [mergePrCheckRow(replacementCheck(replacement), requirements)];
  });
  for (const name of requirements.requiredChecks) {
    if (!checks.some((check) => check.name === name)) checks.push({ name, state: 'pending', required: true });
  }
  return checks;
}

function mergeMethodAllowed(requirements: GithubMergeRequirements, method: ForgeMergeMethod): boolean {
  return requirements.allowedMergeMethods?.includes(method) ?? true;
}

function mergePrMethods(
  policy: MergePolicy,
  requirements: GithubMergeRequirements,
): { methods: ForgeMergeMethod[]; defaultMethod: ForgePrMergeState['defaultMethod'] } {
  const methods: ForgeMergeMethod[] = [];
  if (policy.allow_squash_merge && mergeMethodAllowed(requirements, 'squash')) methods.push('squash');
  if (policy.allow_merge_commit && mergeMethodAllowed(requirements, 'merge')) methods.push('merge');
  if (policy.allow_rebase_merge && mergeMethodAllowed(requirements, 'rebase')) methods.push('rebase');
  const defaultMethod =
    policy.squash_merge_commit_title && methods.includes('squash')
      ? 'squash'
      : policy.merge_commit_title && methods.includes('merge')
        ? 'merge'
        : methods[0] ?? null;
  return { methods, defaultMethod };
}

function mergePrTerminalBlocker(input: MergeEligibilityInput): MergeEligibility | null {
  if (input.state === 'open') return null;
  return {
    eligibility: 'terminal',
    blockers: [{
      code: 'terminal',
      message: input.state === 'merged' ? 'This pull request is merged.' : 'This pull request is closed.',
    }],
  };
}

function mergePrDraftBlocker(input: MergeEligibilityInput): MergeEligibility | null {
  if (!input.isDraft) return null;
  return {
    eligibility: 'blocked',
    blockers: [{ code: 'draft', message: 'Mark the pull request ready for review before merging.' }],
  };
}

function mergePrConflictsBlocker(input: MergeEligibilityInput): MergeEligibility | null {
  if (input.mergeable !== 'conflicting') return null;
  return {
    eligibility: 'blocked',
    blockers: [{ code: 'conflicts', message: 'Conflicts must be resolved before merging.' }],
  };
}

const FAILING_NAMES_SHOWN = 5;

function failingChecksMessage(names: readonly string[], requiredUnknown: boolean): string {
  const shown = names.slice(0, FAILING_NAMES_SHOWN).join(', ');
  const more = names.length - FAILING_NAMES_SHOWN;
  const unknown = requiredUnknown ? ' GitHub could not confirm which checks are required.' : '';
  return `Failing checks: ${shown}${more > 0 ? ` and ${more} more` : ''}.${unknown}`;
}

function mergePrChecksFailingBlocker(input: MergeEligibilityInput, requireOptionalChecks = true): MergeEligibility | null {
  const checks = requireOptionalChecks ? input.checks : input.checks.filter((check) => check.required !== false);
  const failingChecks = checks.filter((check) => check.state === 'failing');
  if (failingChecks.length === 0) return null;
  const names = [...new Set(failingChecks.map((check) => check.name))];
  // Only the pass without optional checks keeps a check because its required flag is unknown.
  const requiredUnknown = !requireOptionalChecks && failingChecks.some((check) => check.required === null);
  return {
    eligibility: 'blocked',
    blockers: [{ code: 'checks-failing', message: failingChecksMessage(names, requiredUnknown) }],
  };
}

function mergePrReviewsBlocker(input: MergeEligibilityInput): MergeEligibility | null {
  if (input.reviewDecision !== 'changes-requested' && input.reviewDecision !== 'review-required') return null;
  return {
    eligibility: 'blocked',
    blockers: [{
      code: 'reviews',
      message: input.reviewDecision === 'changes-requested' ? 'Changes were requested.' : 'A required review is missing.',
    }],
  };
}

function mergePrReviewThreadsBlocker(input: MergeEligibilityInput): MergeEligibility | null {
  if ((input.requirements.unresolvedThreads ?? 0) <= 0) return null;
  return {
    eligibility: 'blocked',
    blockers: [{ code: 'review-threads', message: 'Required review threads must be resolved before merging.' }],
  };
}

function mergePrRulesUnknownBlocker(input: MergeEligibilityInput): MergeEligibility | null {
  if (
    input.reviewDecision !== 'unknown' && input.requirements.readable &&
    !(input.requirements.requiresThreadResolution && input.requirements.unresolvedThreads == null) &&
    !input.checks.some((check) => check.required === true && check.state === 'unknown')
  ) return null;
  return {
    eligibility: 'unknown',
    blockers: [{
      code: 'rules-unknown',
      message: 'GitHub could not confirm review and branch-protection requirements.',
    }],
  };
}

function mergePrPendingBlocker(input: MergeEligibilityInput, requireOptionalChecks = true): MergeEligibility | null {
  const checks = requireOptionalChecks ? input.checks : input.checks.filter((check) => check.required !== false);
  const unstableBlocks = requireOptionalChecks && input.mergeStateStatus?.toUpperCase() === 'UNSTABLE';
  if (!checks.some((check) => check.state === 'pending') && !unstableBlocks) {
    return null;
  }
  return {
    eligibility: 'pending',
    blockers: [{ code: 'pending', message: 'Checks or GitHub mergeability are still pending.' }],
  };
}

function mergePrUnknownBlocker(
  input: MergeEligibilityInput,
  requireOptionalChecks = true,
  forMergeQueue = false,
): MergeEligibility | null {
  // GitHub's aggregate still enforces other rules and required check provider identities.
  // UNSTABLE specifically means required rules and required checks passed while an optional check is failing/pending.
  // Merge queues validate against the latest base branch and block direct merge until enqueued,
  // so BEHIND and BLOCKED are eligible to enqueue (never direct merge) when all preceding guards pass.
  const okStatuses = requireOptionalChecks
    ? (forMergeQueue ? ['CLEAN', 'HAS_HOOKS', 'BEHIND', 'BLOCKED'] : ['CLEAN', 'HAS_HOOKS'])
    : (forMergeQueue ? ['CLEAN', 'HAS_HOOKS', 'UNSTABLE', 'BEHIND', 'BLOCKED'] : ['CLEAN', 'HAS_HOOKS', 'UNSTABLE']);
  if (
    input.mergeable === 'mergeable' &&
    okStatuses.includes(input.mergeStateStatus?.toUpperCase() ?? '') &&
    input.methods.length > 0
  ) return null;
  return {
    eligibility: 'unknown',
    blockers: [{ code: 'unknown', message: 'GitHub could not confirm every merge requirement.' }],
  };
}

function mergePrEligibility(
  input: MergeEligibilityInput,
  requireOptionalChecks = true,
  forMergeQueue = false,
): MergeEligibility {
  return mergePrTerminalBlocker(input)
    ?? mergePrDraftBlocker(input)
    ?? mergePrConflictsBlocker(input)
    ?? mergePrChecksFailingBlocker(input, requireOptionalChecks)
    ?? mergePrReviewsBlocker(input)
    ?? mergePrReviewThreadsBlocker(input)
    ?? mergePrRulesUnknownBlocker(input)
    ?? mergePrPendingBlocker(input, requireOptionalChecks)
    ?? mergePrUnknownBlocker(input, requireOptionalChecks, forMergeQueue)
    ?? { eligibility: 'ready', blockers: [] };
}

function mergeQueueEligibilityFlags(
  requiresMergeQueue: boolean,
  eligibilityInput: MergeEligibilityInput,
): Partial<Pick<ForgePrMergeState, 'canEnqueue' | 'canEnqueueWithoutOptionalChecks'>> {
  if (!requiresMergeQueue) return {};
  const canEnqueue = mergePrEligibility(eligibilityInput, true, true).eligibility === 'ready';
  const canEnqueueWithoutOptionalChecks = !canEnqueue && mergePrEligibility(eligibilityInput, false, true).eligibility === 'ready';
  return {
    ...(canEnqueue ? { canEnqueue: true } : {}),
    ...(canEnqueueWithoutOptionalChecks ? { canEnqueueWithoutOptionalChecks: true } : {}),
  };
}

function mergeQueueStateFlags(
  pr: z.infer<typeof mergePrSchema>,
  policy: z.infer<typeof repoMergePolicySchema>,
  requirements: GithubMergeRequirements,
): Partial<Pick<
  ForgePrMergeState,
  'requiresMergeQueue' | 'isInMergeQueue' | 'autoMergeEnabled' | 'autoMergeAllowed' | 'mergeQueueEvicted' | 'queueStateUnknown'
>> {
  const requiresMergeQueue = requirements.requiresMergeQueue === true;
  const headMismatch =
    requirements.queueHeadSha !== undefined &&
    requirements.queueHeadSha.toLowerCase() !== pr.headRefOid.toLowerCase();
  const queueStateUnknown = (requiresMergeQueue && requirements.queueStateUnknown === true) || headMismatch;
  const isInMergeQueue = !queueStateUnknown && (pr.isInMergeQueue === true || requirements.isInMergeQueue === true);
  const autoMergeEnabled = pr.autoMergeRequest !== null && pr.autoMergeRequest !== undefined;
  const autoMergeAllowed = policy.allow_auto_merge === true;
  const mergeQueueEvicted =
    !queueStateUnknown && !isInMergeQueue && (pr.mergeQueueEvicted === true || requirements.mergeQueueEvicted === true);
  return {
    ...(requiresMergeQueue ? { requiresMergeQueue: true } : {}),
    ...(isInMergeQueue ? { isInMergeQueue: true } : {}),
    ...(autoMergeEnabled ? { autoMergeEnabled: true } : {}),
    ...(autoMergeAllowed ? { autoMergeAllowed: true } : {}),
    ...(mergeQueueEvicted ? { mergeQueueEvicted: true } : {}),
    ...(queueStateUnknown ? { queueStateUnknown: true } : {}),
  };
}

/** What blocks the merge once optional checks are ignored; undefined while that pass is ready. */
function blockersWithoutOptionalChecks(
  input: MergeEligibilityInput,
  canMerge: boolean,
): Pick<ForgePrMergeState, 'blockersWithoutOptionalChecks'> {
  if (canMerge) return {};
  const optional = mergePrEligibility(input, false, input.requirements.requiresMergeQueue === true);
  return optional.eligibility === 'ready' ? {} : { blockersWithoutOptionalChecks: optional.blockers };
}

type MergeVerdict = NonNullable<ForgePrMergeState['whenReady']>;

function mergeVerdict(input: MergeEligibilityInput): MergeVerdict {
  const { eligibility, blockers } = mergePrEligibility(input, true);
  const canMerge = eligibility === 'ready';
  const canMergeWithoutOptionalChecks = !canMerge && mergePrEligibility(input, false).eligibility === 'ready';
  return {
    eligibility,
    blockers,
    ...blockersWithoutOptionalChecks(input, canMerge),
    canMerge,
    ...(canMergeWithoutOptionalChecks ? { canMergeWithoutOptionalChecks: true } : {}),
    ...mergeQueueEligibilityFlags(input.requirements.requiresMergeQueue === true, input),
  };
}

/** The verdict of an open draft once it is marked ready. GitHub's `DRAFT` status names no other blocker. */
function verdictWhenReady(input: MergeEligibilityInput): Pick<ForgePrMergeState, 'whenReady'> {
  if (!input.isDraft || input.state !== 'open') return {};
  const mergeStateStatus = input.mergeStateStatus?.toUpperCase() === 'DRAFT' ? 'CLEAN' : input.mergeStateStatus;
  return { whenReady: mergeVerdict({ ...input, isDraft: false, mergeStateStatus }) };
}

/** `extraRuns` are runs of the head the rollup omits; they can show that a cancelled rollup run was replaced. */
export function normalizeMergeState(
  raw: unknown,
  policyRaw: unknown,
  requirements: GithubMergeRequirements,
  extraRuns: readonly CheckRun[] = [],
): ForgePrMergeState {
  const pr = mergePrSchema.parse(raw);
  const policy = repoMergePolicySchema.parse(policyRaw);
  const state = mergePrLifecycleState(pr);
  const mergeable = mergePrMergeable(pr);
  const reviewDecision = mergePrReviewDecision(pr, requirements);
  const checks = mergePrChecks(pr, requirements, extraRuns);
  const { methods, defaultMethod } = mergePrMethods(policy, requirements);
  const eligibilityInput: MergeEligibilityInput = {
    state,
    isDraft: pr.isDraft,
    mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    checks,
    reviewDecision,
    requirements,
    methods,
  };
  const verdict = mergeVerdict(eligibilityInput);
  const canOverride =
    !verdict.canMerge &&
    state === 'open' &&
    !pr.isDraft &&
    mergeable !== 'conflicting' &&
    methods.length > 0;
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state,
    isDraft: pr.isDraft,
    headRef: pr.headRefName,
    baseRef: pr.baseRefName,
    headSha: pr.headRefOid,
    mergeable,
    reviewDecision,
    checks,
    methods,
    defaultMethod,
    ...verdict,
    canOverride,
    ...verdictWhenReady(eligibilityInput),
    ...mergeQueueStateFlags(pr, policy, requirements),
  };
}
