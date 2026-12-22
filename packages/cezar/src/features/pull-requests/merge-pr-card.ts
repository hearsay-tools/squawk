import { prCardSweep } from './card-sweep.ts';
import { ForgeRateLimitedError, z } from '@hearsay-tools/squawk/plugin';
import {
  cardPullRequestFromRecord,
  cardPullRequestIdentitySchema,
  pullRequestBriefSchema,
  type CardField,
  type CardPullRequestIdentity,
  type CardUiDescriptor,
  type PullRequestCardViewProps,
  type SupervisorCard,
} from '@hearsay-tools/squawk/plugin/contract/cards';
import { DEFAULT_PULL_REQUEST_HOST } from '@hearsay-tools/squawk/plugin/contract/pull-request-urls';
import {
  CardSubmitRefusalError,
  type CardCreateContext,
  type CardExecuteContext,
  type CardForgeServices,
  type CardExecutionResult,
  type CardKindDefinition,
  type CardOpenCheck,
  type CardProjectForge,
  type CardReconcileContext,
  type CardReconcileOutcome,
  type CardUiContext,
} from '../../core/card-kind-registry.ts';
import { defined } from '../../core/defined.ts';
import {
  pullRequestWebUrl,
  type ForgeMergeMethod,
  type ForgePrMergeState,
  type ForgeRemote,
} from '../../core/forge-registry.ts';
import { parsePullRequestUrl, pullRequestKey } from '../../runs/pull-requests.ts';
import { projectForgeWebRoot } from '../../server/project-forge.ts';
import {
  isMergeInFlight,
  isPullRequestInRepository,
  mergeBlocker,
  mergeInFlightMessage,
  prMatchesExpectedTarget,
  promoteDraftPullRequest,
  resolveMergeDriverFromForge,
  resolveMergeMethod,
  selectMergeStrategy,
  type MergeStrategy,
  type ResolvedMergeDriver,
} from '../../server/pr-merge-helpers.ts';

/**
 * Built-in `merge_pr` operator card kind (`.ai/specs/2026-12-06-supervisor-cards.md` §1, §4, §5,
 * Lock & Ownership Table, Slice 3).
 *
 * Agents propose merging a pull request; only the human operator can edit options and submit.
 * Execution reuses `CompletionActionCoordinator`'s safety checks (forge capability, repository and
 * head ownership, draft promotion, CI checks, mergeability blockers, already-merged reconciliation)
 * and persists the resolved target in `effectiveTarget` so crashes reconcile against operator edits.
 */

const SHA_RE = /^[0-9a-f]{40}$/i;
const DEFAULT_METHOD_SENTINEL = 'default';
const SETTLED_CONTINUABLE_STATUSES = new Set(['done', 'review', 'failed']);
const RECONCILE_LOOKUP_TIMEOUT_MS = 15_000;

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function optionalSha(value: string | undefined): string | undefined {
  const trimmed = optionalTrimmed(value);
  return trimmed ? trimmed.toLowerCase() : undefined;
}

function parsePositiveIntInput(value: number | string | undefined): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : undefined;
  }
  const trimmed = optionalTrimmed(value);
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeIdentity(identity: CardPullRequestIdentity): CardPullRequestIdentity {
  const host = identity.host?.toLowerCase();
  const owner = identity.owner.toLowerCase();
  const repo = identity.repo.toLowerCase();
  return !host || host === DEFAULT_PULL_REQUEST_HOST
    ? { owner, repo, number: identity.number }
    : { host, owner, repo, number: identity.number };
}

function identityFromRemote(remote: ForgeRemote, number: number): CardPullRequestIdentity {
  return normalizeIdentity({ host: remote.host, owner: remote.owner, repo: remote.repo, number });
}

function targetSelectorConflict(input: {
  prUrl?: string | undefined;
  url?: string | undefined;
  prNumber?: number | undefined;
  number?: number | undefined;
  pr?: CardPullRequestIdentity | undefined;
}): string | undefined {
  const urlPrs = [input.prUrl, input.url].filter((v): v is string => Boolean(v)).map((v) => parsePullRequestUrl(v)).filter((v): v is CardPullRequestIdentity => Boolean(v));
  const fullIdentities = [...(input.pr ? [normalizeIdentity(input.pr)] : []), ...urlPrs];
  if (fullIdentities.length > 1) {
    const first = pullRequestKey(fullIdentities[0]!);
    if (fullIdentities.some((id) => pullRequestKey(id) !== first)) {
      return 'Conflicting pull request target selectors (pr, prUrl, url) must refer to the same pull request';
    }
  }
  const numbers = [input.prNumber, input.number].filter((n): n is number => n !== undefined);
  const expectedNumber = fullIdentities[0]?.number ?? numbers[0];
  if (expectedNumber !== undefined && numbers.some((n) => n !== expectedNumber)) {
    return 'Conflicting pull request numbers across target selectors';
  }
  return undefined;
}

export const mergePrCardInputSchema = z.object({
  prUrl: z.string().url().max(2_048).optional(),
  url: z.string().url().max(2_048).optional(),
  prNumber: z.number().int().positive().optional(),
  number: z.number().int().positive().optional(),
  pr: cardPullRequestIdentitySchema.optional(),
  branch: z.string().trim().min(1).max(255).optional(),
  expectedHeadRef: z.string().trim().min(1).max(255).optional(),
  expectedHeadSha: z.string().trim().regex(SHA_RE, 'expectedHeadSha must be a full 40-character git commit SHA').transform((value) => value.toLowerCase()).optional(),
  method: z.enum(['squash', 'merge', 'rebase']).optional(),
  requirePassingChecks: z.boolean().optional(),
  markReady: z.boolean().optional(),
  /** Optional here so that a saved card without one still opens and merges; `checkCreate` requires it. */
  brief: pullRequestBriefSchema.optional(),
}).strict().superRefine((input, ctx) => {
  const rawUrl = input.prUrl ?? input.url;
  const rawNumber = input.prNumber ?? input.number;
  if (!rawUrl && rawNumber === undefined && !input.pr) {
    ctx.addIssue({
      code: 'custom',
      message: 'merge_pr requires prUrl, url, prNumber, number, or pr',
    });
    return;
  }
  for (const field of ['prUrl', 'url'] as const) {
    const candidate = input[field];
    if (candidate && !parsePullRequestUrl(candidate)) {
      ctx.addIssue({ code: 'custom', path: [field], message: 'Pull request URL must point to a valid pull request' });
    }
  }
  const conflict = targetSelectorConflict(input);
  if (conflict) ctx.addIssue({ code: 'custom', message: conflict });
});

export type MergePrCardInput = z.infer<typeof mergePrCardInputSchema>;

export const mergePrCardSubmitSchema = z.object({
  prUrl: z.string().max(2_048).optional(),
  url: z.string().max(2_048).optional(),
  prNumber: z.union([z.number().int().positive(), z.string().max(32)]).optional(),
  number: z.union([z.number().int().positive(), z.string().max(32)]).optional(),
  method: z.enum([DEFAULT_METHOD_SENTINEL, 'squash', 'merge', 'rebase']).optional(),
  expectedHeadRef: z.string().max(255).optional(),
  expectedHeadSha: z.string().max(64).optional(),
  requirePassingChecks: z.boolean().optional(),
  markReady: z.boolean().optional(),
}).strict().superRefine((submit, ctx) => {
  const rawUrl = optionalTrimmed(submit.prUrl ?? submit.url);
  if (rawUrl && !parsePullRequestUrl(rawUrl)) {
    ctx.addIssue({
      code: 'custom',
      path: [submit.prUrl !== undefined ? 'prUrl' : 'url'],
      message: 'Pull request URL must point to a valid pull request',
    });
  }
  const rawNumber = submit.prNumber ?? submit.number;
  if (typeof rawNumber === 'string' && rawNumber.trim().length > 0 && parsePositiveIntInput(rawNumber) === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: [submit.prNumber !== undefined ? 'prNumber' : 'number'],
      message: 'Pull request number must be a positive integer',
    });
  }
  const sha = optionalTrimmed(submit.expectedHeadSha);
  if (sha && !SHA_RE.test(sha)) {
    ctx.addIssue({
      code: 'custom',
      path: ['expectedHeadSha'],
      message: 'expectedHeadSha must be a full 40-character git commit SHA',
    });
  }
});

export type MergePrCardSubmit = z.infer<typeof mergePrCardSubmitSchema>;

export interface EffectiveMergePrTarget extends Record<string, unknown> {
  pr: CardPullRequestIdentity;
  number: number;
  url?: string;
  method?: ForgeMergeMethod;
  expectedHeadRef?: string;
  expectedHeadSha?: string;
  requirePassingChecks: boolean;
  markReady: boolean;
}

function resolveInputPrIdentity(
  input: MergePrCardInput,
  remote?: ForgeRemote,
): CardPullRequestIdentity | undefined {
  const direct = cardPullRequestFromRecord(input);
  if (direct) return direct;
  const num = input.prNumber ?? input.number;
  if (num !== undefined && remote) return identityFromRemote(remote, num);
  return undefined;
}

function parseEffectiveTarget(raw: Record<string, unknown> | undefined): EffectiveMergePrTarget | undefined {
  if (!raw) return undefined;
  const pr = cardPullRequestFromRecord(raw);
  if (!pr) return undefined;
  const method = raw.method === 'squash' || raw.method === 'merge' || raw.method === 'rebase'
    ? raw.method
    : undefined;
  const expectedHeadSha = typeof raw.expectedHeadSha === 'string' ? optionalSha(raw.expectedHeadSha) : undefined;
  return {
    pr,
    number: pr.number,
    ...(typeof raw.url === 'string' && raw.url ? { url: raw.url } : {}),
    ...(method ? { method } : {}),
    ...(typeof raw.expectedHeadRef === 'string' && raw.expectedHeadRef ? { expectedHeadRef: raw.expectedHeadRef } : {}),
    ...(expectedHeadSha ? { expectedHeadSha } : {}),
    requirePassingChecks: typeof raw.requirePassingChecks === 'boolean' ? raw.requirePassingChecks : true,
    markReady: typeof raw.markReady === 'boolean' ? raw.markReady : true,
  };
}

function pickSubmittedPr(
  input: MergePrCardInput,
  submit: MergePrCardSubmit,
  inputPr: CardPullRequestIdentity | undefined,
  remote: ForgeRemote | undefined,
): { pr: CardPullRequestIdentity; url?: string | undefined } | undefined {
  const submitUrl = optionalTrimmed(submit.prUrl ?? submit.url);
  if (submitUrl) {
    const pr = parsePullRequestUrl(submitUrl);
    return pr ? { pr, url: submitUrl } : undefined;
  }
  const submitNum = parsePositiveIntInput(submit.prNumber ?? submit.number);
  if (submitNum !== undefined) {
    const pr = remote
      ? identityFromRemote(remote, submitNum)
      : inputPr
        ? normalizeIdentity({ ...inputPr, number: submitNum })
        : undefined;
    return pr ? { pr, url: pullRequestWebUrl(pr) } : undefined;
  }
  if (!inputPr) return undefined;
  return { pr: inputPr, url: optionalTrimmed(input.prUrl ?? input.url) ?? pullRequestWebUrl(inputPr) };
}

function payloadHeadRef(input: MergePrCardInput): string | undefined {
  return optionalTrimmed(input.expectedHeadRef ?? input.branch);
}

/** The submitted branch, else the payload's, else the PR's current head branch (spec 2026-12-12 §3). */
async function resolveExpectedHeadRef(
  input: MergePrCardInput,
  submit: MergePrCardSubmit,
  pr: CardPullRequestIdentity,
  projectForge: CardProjectForge | null | undefined,
): Promise<string | undefined> {
  const named = optionalTrimmed(submit.expectedHeadRef) ?? payloadHeadRef(input);
  if (named) return named;
  const read = await projectForge?.client.prMergeState?.(pr.number, { refresh: true }).catch(() => undefined);
  return read?.available ? optionalTrimmed(read.mergeState.headRef) : undefined;
}

function resolvePreferredMethod(
  inputMethod: ForgeMergeMethod | undefined,
  submitMethod: MergePrCardSubmit['method'],
): ForgeMergeMethod | undefined {
  if (submitMethod === undefined) return inputMethod;
  return submitMethod === DEFAULT_METHOD_SENTINEL ? undefined : submitMethod;
}

function hasTargetChanged(
  input: MergePrCardInput,
  inputPr: CardPullRequestIdentity | undefined,
  pickedPr: CardPullRequestIdentity,
): boolean {
  if (inputPr) return pullRequestKey(pickedPr) !== pullRequestKey(inputPr);
  const inputNumber = input.prNumber ?? input.number;
  return inputNumber !== undefined && pickedPr.number !== inputNumber;
}

async function resolveExpectedHeadSha(
  input: MergePrCardInput,
  submit: MergePrCardSubmit,
  targetChanged: boolean,
  expectedHeadRef: string | undefined,
  ctx?: CardCreateContext,
): Promise<string | undefined> {
  const submitted = optionalSha(submit.expectedHeadSha);
  if (submitted) return submitted;
  const explicit = targetChanged ? undefined : optionalSha(input.expectedHeadSha);
  if (explicit) return explicit;
  // A PR on the task's own branch, the card's or one the operator switched to, pins the local head.
  const branch = ctx?.run.branch;
  if (!branch || expectedHeadRef !== branch || !ctx?.services?.forge?.getBranchHead) return undefined;
  const localHead = await ctx.services.forge.getBranchHead(branch).catch(() => undefined);
  return localHead && SHA_RE.test(localHead.trim()) ? localHead.trim().toLowerCase() : undefined;
}

async function resolveMergePrTarget(
  input: MergePrCardInput,
  submit: MergePrCardSubmit,
  ctx?: CardCreateContext,
): Promise<EffectiveMergePrTarget | undefined> {
  const projectForge = await ctx?.services?.forge?.resolveProjectForge().catch(() => null);
  const remote = projectForge?.remote;
  const inputPr = resolveInputPrIdentity(input, remote);
  const picked = pickSubmittedPr(input, submit, inputPr, remote);
  if (!picked) return undefined;

  const targetChanged = hasTargetChanged(input, inputPr, picked.pr);
  const expectedHeadRef = await resolveExpectedHeadRef(input, submit, picked.pr, projectForge);
  const expectedHeadSha = await resolveExpectedHeadSha(input, submit, targetChanged, expectedHeadRef, ctx);
  const method = resolvePreferredMethod(input.method, submit.method);

  return {
    pr: picked.pr,
    number: picked.pr.number,
    ...defined({ url: picked.url, method, expectedHeadRef, expectedHeadSha }),
    requirePassingChecks: submit.requirePassingChecks ?? input.requirePassingChecks ?? true,
    markReady: submit.markReady ?? input.markReady ?? true,
  };
}

function buildPrTargetFields(input: MergePrCardInput, cardPr: CardPullRequestIdentity | undefined): CardField[] {
  const pr = cardPr ?? cardPullRequestFromRecord(input);
  const initialUrl = pr ? pullRequestWebUrl(pr) : optionalTrimmed(input.prUrl ?? input.url);
  const initialNumber = pr?.number ?? input.prNumber ?? input.number;
  if (initialUrl) {
    return [{
      id: 'prUrl',
      type: 'text',
      label: 'PR URL',
      defaultValue: initialUrl,
      placeholder: 'https://github.com/owner/repo/pull/123',
      required: true,
      advanced: true,
    }];
  }
  if (initialNumber === undefined) return [];
  return [{
    id: 'prNumber',
    type: 'text',
    label: 'PR number',
    defaultValue: String(initialNumber),
    placeholder: '123',
    required: true,
    advanced: true,
  }];
}

function requirePassingChecksHint(input: MergePrCardInput): string {
  return input.requirePassingChecks === false
    ? 'The agent proposed off. Branch rules still apply.'
    : 'Merge only when CI checks are present and pass';
}

function buildMergePrFields(input: MergePrCardInput, ctx: CardUiContext): CardField[] {
  const defaultBranch = payloadHeadRef(input) ?? '';
  return [
    {
      id: 'method',
      type: 'single_select',
      label: 'Merge method',
      options: [
        { value: DEFAULT_METHOD_SENTINEL, label: 'Repository default' },
        { value: 'squash', label: 'Squash' },
        { value: 'merge', label: 'Merge commit' },
        { value: 'rebase', label: 'Rebase' },
      ],
      defaultValue: input.method ?? DEFAULT_METHOD_SENTINEL,
    },
    {
      id: 'requirePassingChecks',
      type: 'toggle',
      label: 'Require passing checks',
      description: requirePassingChecksHint(input),
      defaultValue: input.requirePassingChecks ?? true,
    },
    {
      id: 'markReady',
      type: 'toggle',
      label: 'Mark draft ready',
      description: 'Promote a draft before the merge',
      defaultValue: input.markReady ?? true,
    },
    ...buildPrTargetFields(input, ctx.card.pr),
    {
      id: 'expectedHeadRef',
      type: 'text',
      label: 'Expected branch',
      defaultValue: defaultBranch,
      placeholder: 'PR branch',
      advanced: true,
    },
    {
      id: 'expectedHeadSha',
      type: 'text',
      label: 'Expected head SHA',
      defaultValue: optionalTrimmed(input.expectedHeadSha) ?? '',
      placeholder: 'Current PR head',
      advanced: true,
    },
  ];
}

function alreadyMergedResult(
  identity: CardPullRequestIdentity,
  url: string | undefined,
  headSha?: string,
): CardExecutionResult {
  return {
    outcomeSummary: `PR #${identity.number} was already merged`,
    outcomeData: {
      number: identity.number,
      ...(url ? { url } : {}),
      pr: identity,
      alreadyMerged: true,
      ...(headSha ? { headSha } : {}),
    },
  };
}

function mergedResult(
  identity: CardPullRequestIdentity,
  merged: { number: number; url: string; method: ForgeMergeMethod; mergeCommitSha?: string },
): CardExecutionResult {
  const shortSha = merged.mergeCommitSha ? ` (${merged.mergeCommitSha.slice(0, 7)})` : '';
  return {
    outcomeSummary: `Merged PR #${merged.number} via ${merged.method}${shortSha}`,
    outcomeData: {
      number: merged.number,
      url: merged.url,
      method: merged.method,
      pr: identity,
      ...(merged.mergeCommitSha ? { mergeSha: merged.mergeCommitSha } : {}),
    },
  };
}

function queuedResult(
  identity: CardPullRequestIdentity,
  queued: { number: number; url: string; queueEntryId?: string },
): CardExecutionResult {
  return {
    outcomeSummary: `Enqueued PR #${queued.number} in merge queue`,
    outcomeData: {
      number: queued.number,
      url: queued.url,
      pr: identity,
      isInMergeQueue: true,
      queued: true,
      ...(queued.queueEntryId ? { queueEntryId: queued.queueEntryId } : {}),
    },
  };
}

function autoMergeEnabledResult(
  identity: CardPullRequestIdentity,
  armed: { number: number; url: string; method?: ForgeMergeMethod },
): CardExecutionResult {
  return {
    outcomeSummary: `Enabled auto-merge on PR #${armed.number}`,
    outcomeData: {
      number: armed.number,
      url: armed.url,
      pr: identity,
      autoMergeEnabled: true,
      ...(armed.method ? { method: armed.method } : {}),
    },
  };
}

function alreadyInFlightResult(
  identity: CardPullRequestIdentity,
  state: ForgePrMergeState,
  targetUrl: string | undefined,
): CardExecutionResult {
  const url = state.url || targetUrl;
  if (state.isInMergeQueue) {
    return {
      outcomeSummary: `PR #${identity.number} is already in the merge queue`,
      outcomeData: {
        number: identity.number,
        ...(url ? { url } : {}),
        pr: identity,
        isInMergeQueue: true,
        queued: true,
        alreadyQueued: true,
      },
    };
  }
  return {
    outcomeSummary: `PR #${identity.number} already has auto-merge enabled`,
    outcomeData: {
      number: identity.number,
      ...(url ? { url } : {}),
      pr: identity,
      autoMergeEnabled: true,
      alreadyAutoMergeEnabled: true,
    },
  };
}

async function promoteDraftIfNeeded(
  resolved: ResolvedMergeDriver,
  target: EffectiveMergePrTarget,
  state: ForgePrMergeState,
  canProceed?: () => boolean,
): Promise<ForgePrMergeState> {
  if (!state.isDraft) return state;
  if (canProceed && !canProceed()) {
    throw new CardSubmitRefusalError('incompatible_state', 'Card submission was cancelled before marking the PR ready.', { mutated: false });
  }
  if (!target.markReady) {
    throw new CardSubmitRefusalError(
      'pr_draft',
      'The PR is still a draft. Enable "Mark draft ready" or mark it ready before merging.',
      { mutated: false },
    );
  }
  const ready = await promoteDraftPullRequest(resolved.driver, resolved.forgeId, target.number, {
    expectedHeadSha: target.expectedHeadSha ?? state.headSha,
    expectedHeadRef: target.expectedHeadRef ?? state.headRef,
    canProceed,
  });
  if (canProceed && !canProceed()) {
    throw new CardSubmitRefusalError('incompatible_state', 'Card submission was cancelled while marking the PR ready.', { mutated: false });
  }
  if (!ready || typeof ready === 'string') {
    throw new CardSubmitRefusalError(
      'draft_ready_failed',
      ready ?? 'Could not mark the draft PR ready for review.',
      { mutated: false },
    );
  }
  const expected = { expectedHeadRef: target.expectedHeadRef, expectedHeadSha: target.expectedHeadSha };
  if (!prMatchesExpectedTarget(ready.mergeState, target.pr, resolved.repository, expected)) {
    throw new CardSubmitRefusalError(
      'ownership_mismatch',
      'The PR changed while it was marked ready. Review its branch and head before retrying.',
      { mutated: false },
    );
  }
  return ready.mergeState;
}

async function resolveLiveMergeState(
  resolved: ResolvedMergeDriver,
  target: EffectiveMergePrTarget,
  canProceed?: () => boolean,
): Promise<{ alreadyMerged: CardExecutionResult } | { state: ForgePrMergeState }> {
  if (canProceed && !canProceed()) {
    throw new CardSubmitRefusalError('incompatible_state', 'Card submission was cancelled before checking PR state.', { mutated: false });
  }
  let stateResult: Awaited<ReturnType<ResolvedMergeDriver['driver']['prMergeState']>>;
  try {
    stateResult = await resolved.driver.prMergeState(target.number, { refresh: true });
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) {
      throw new CardSubmitRefusalError('merge_unavailable', err.message, { mutated: false });
    }
    throw err;
  }
  if (canProceed && !canProceed()) {
    throw new CardSubmitRefusalError('incompatible_state', 'Card submission was cancelled while checking PR state.', { mutated: false });
  }
  if (!stateResult.available) {
    throw new CardSubmitRefusalError('merge_unavailable', stateResult.reason, { mutated: false });
  }
  const state = stateResult.mergeState;
  const expected = { expectedHeadRef: target.expectedHeadRef, expectedHeadSha: target.expectedHeadSha };
  if (!prMatchesExpectedTarget(state, target.pr, resolved.repository, expected)) {
    throw new CardSubmitRefusalError(
      'ownership_mismatch',
      'The PR repository, branch, or head SHA differs from the expected target. Review the PR before retrying.',
      { mutated: false },
    );
  }
  if (state.state === 'merged') {
    return { alreadyMerged: alreadyMergedResult(target.pr, state.url || target.url, state.headSha) };
  }
  if (state.state !== 'open') {
    throw new CardSubmitRefusalError('pr_closed', `PR #${target.number} is closed without a merge.`, { mutated: false });
  }
  if (isMergeInFlight(state)) {
    return { alreadyMerged: alreadyInFlightResult(target.pr, state, target.url) };
  }
  return { state: await promoteDraftIfNeeded(resolved, target, state, canProceed) };
}

async function reconcileViaLiveState(
  forgeServices: NonNullable<NonNullable<CardReconcileContext['services']>['forge']>,
  identity: CardPullRequestIdentity,
  targetUrl: string | undefined,
  expected?: { readonly expectedHeadRef?: string | undefined; readonly expectedHeadSha?: string | undefined },
): Promise<CardReconcileOutcome | undefined> {
  try {
    const projectForge = await forgeServices.resolveProjectForge();
    if (!projectForge?.client.prMergeState) return undefined;
    const repository = projectForgeWebRoot(projectForge);
    if (!isPullRequestInRepository(identity, repository)) return undefined;
    const live = await projectForge.client.prMergeState(identity.number, { refresh: true });
    if (!live.available) return undefined;
    if (live.mergeState.state === 'merged') {
      return {
        state: 'submitted',
        result: {
          outcomeSummary: `Merged PR #${identity.number}`,
          outcomeData: {
            number: identity.number,
            url: live.mergeState.url || targetUrl,
            pr: identity,
            reconciled: true,
          },
        },
      };
    }
    const matchesTarget =
      live.mergeState.state === 'open' &&
      prMatchesExpectedTarget(live.mergeState, identity, repository, expected ?? {});
    if (matchesTarget && live.mergeState.isInMergeQueue) {
      return {
        state: 'submitted',
        result: {
          outcomeSummary: `Enqueued PR #${identity.number} in merge queue`,
          outcomeData: {
            number: identity.number,
            url: live.mergeState.url || targetUrl,
            pr: identity,
            isInMergeQueue: true,
            queued: true,
            reconciled: true,
          },
        },
      };
    }
    if (matchesTarget && live.mergeState.autoMergeEnabled) {
      return {
        state: 'submitted',
        result: {
          outcomeSummary: `Enabled auto-merge on PR #${identity.number}`,
          outcomeData: {
            number: identity.number,
            url: live.mergeState.url || targetUrl,
            pr: identity,
            autoMergeEnabled: true,
            reconciled: true,
          },
        },
      };
    }
    const detail = live.mergeState.state === 'open' && !matchesTarget && isMergeInFlight(live.mergeState)
      ? `PR #${identity.number} changed head or branch while submitting.`
      : `PR #${identity.number} is ${live.mergeState.state} after an interrupted merge submission.`;
    return {
      state: 'open',
      note: `${detail} Verify the PR on the forge before retrying.`,
    };
  } catch {
    return undefined;
  }
}

async function reconcileViaBatchLookup(
  forgeServices: NonNullable<NonNullable<CardReconcileContext['services']>['forge']>,
  identity: CardPullRequestIdentity,
  targetUrl: string | undefined,
): Promise<CardReconcileOutcome | undefined> {
  try {
    const merged = await forgeServices.lookupMergedPullRequests(
      [identity],
      AbortSignal.timeout(RECONCILE_LOOKUP_TIMEOUT_MS),
    );
    const match = merged.find((pr) => pullRequestKey(pr) === pullRequestKey(identity));
    if (!match) return undefined;
    return {
      state: 'submitted',
      result: {
        outcomeSummary: `Merged PR #${identity.number}`,
        outcomeData: {
          number: identity.number,
          ...(targetUrl ? { url: targetUrl } : {}),
          pr: identity,
          mergedAt: match.mergedAt,
          reconciled: true,
        },
      },
    };
  } catch {
    return undefined;
  }
}

function assertMergeTargetGuards(
  target: EffectiveMergePrTarget,
  repository: string,
  runBranch: string | undefined,
): void {
  if (!isPullRequestInRepository(target.pr, repository)) {
    throw new CardSubmitRefusalError(
      'repository_mismatch',
      `PR ${pullRequestKey(target.pr)} does not belong to this project's repository.`,
      { mutated: false },
    );
  }
  if (!target.expectedHeadSha && runBranch && target.expectedHeadRef === runBranch) {
    throw new CardSubmitRefusalError(
      'ownership_mismatch',
      `Local branch "${runBranch}" head could not be resolved; enter the expected head SHA explicitly to merge.`,
      { mutated: false },
    );
  }
}

async function executeMergeStrategy(
  resolved: ResolvedMergeDriver,
  target: EffectiveMergePrTarget,
  state: ForgePrMergeState,
  strategy: MergeStrategy,
  canProceed?: () => boolean,
): Promise<CardExecutionResult> {
  const expectedHeadSha = target.expectedHeadSha ?? state.headSha;
  const expectedHeadRef = target.expectedHeadRef ?? state.headRef;
  if (strategy === 'enqueue') {
    const queued = await resolved.driver.enqueuePR!(target.number, {
      expectedHeadSha,
      expectedHeadRef,
      requirePassingChecks: target.requirePassingChecks,
      ...(canProceed ? { canProceed } : {}),
    });
    if (!queued.queued) {
      // Throw a plain Error so CardController runs reconcileSubmitting in case the PR entered the queue.
      throw new Error(queued.error);
    }
    return queuedResult(target.pr, queued);
  }
  if (strategy === 'auto-merge') {
    const method = target.method ?? resolveMergeMethod(state);
    const armed = await resolved.driver.enableAutoMerge!(target.number, {
      ...(method ? { method } : {}),
      expectedHeadSha,
      expectedHeadRef,
      requirePassingChecks: target.requirePassingChecks,
      ...(canProceed ? { canProceed } : {}),
    });
    if (!armed.enabled) {
      // Throw a plain Error so CardController runs reconcileSubmitting in case auto-merge armed.
      throw new Error(armed.error);
    }
    return autoMergeEnabledResult(target.pr, armed);
  }
  const method = resolveMergeMethod(state, target.method);
  if (!method) {
    throw new CardSubmitRefusalError('merge_blocked', 'The repository has no permitted merge method.', { mutated: false });
  }
  const merged = await resolved.driver.mergePR!(target.number, {
    method,
    expectedHeadSha,
    expectedHeadRef,
    requirePassingChecks: target.requirePassingChecks,
    ...(canProceed ? { canProceed } : {}),
  });
  if (!merged.merged) {
    // Throw a plain Error so CardController runs reconcileSubmitting in case the merge landed.
    throw new Error(merged.error);
  }
  return mergedResult(target.pr, merged);
}

/** One live read of whether the owner can merge now (`.ai/specs/2026-12-12-merge-card-checks-itself.md` §1). */
type MergeReadiness =
  | { readonly state: 'ready' }
  | { readonly state: 'blocked'; readonly reason: string }
  | { readonly state: 'merged' }
  | { readonly state: 'unknown'; readonly reason: string };

/** The state Merge acts on: with "Mark draft ready" on, a draft counts as the ready PR it becomes. */
function stateAtMerge(state: ForgePrMergeState, input: MergePrCardInput): ForgePrMergeState {
  if (!state.isDraft || !state.whenReady || input.markReady === false) return state;
  return { ...state, isDraft: false, ...state.whenReady };
}

function blockedOnLiveState(state: ForgePrMergeState, input: MergePrCardInput, resolved: ResolvedMergeDriver): string | undefined {
  if (state.state !== 'open') return `PR #${state.number} is closed.`;
  if (isMergeInFlight(state)) return mergeInFlightMessage(state);
  const requirePassingChecks = input.requirePassingChecks ?? true;
  const selection = selectMergeStrategy(resolved.driver, state, { requirePassingChecks });
  if (!selection.ok) return selection.reason;
  return mergeBlocker(state, { requirePassingChecks, preferredMethod: input.method, strategy: selection.strategy });
}

async function readMergeReadiness(
  resolved: ResolvedMergeDriver,
  pr: CardPullRequestIdentity,
  input: MergePrCardInput,
): Promise<MergeReadiness> {
  if (!isPullRequestInRepository(pr, resolved.repository)) {
    return { state: 'blocked', reason: `PR ${pullRequestKey(pr)} does not belong to this project's repository.` };
  }
  let read;
  try {
    read = await resolved.driver.prMergeState(pr.number, { refresh: true });
  } catch (error) {
    return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) };
  }
  if (!read.available) return { state: 'unknown', reason: read.reason };
  const state = stateAtMerge(read.mergeState, input);
  const expected = { expectedHeadRef: payloadHeadRef(input), expectedHeadSha: optionalSha(input.expectedHeadSha) };
  if (!prMatchesExpectedTarget(state, pr, resolved.repository, expected)) {
    return { state: 'blocked', reason: 'The PR repository, branch, or head SHA differs from the card\'s expected target.' };
  }
  if (state.state === 'merged') return { state: 'merged' };
  const blocker = blockedOnLiveState(state, input, resolved);
  if (!blocker) return { state: 'ready' };
  // GitHub has not confirmed the state (mergeability still computing after a push, or branch
  // rules unreadable): the PR may well be mergeable, so this is no blocker yet.
  if (state.mergeable === 'unknown' || state.blockers.some((entry) => entry.code === 'rules-unknown')) {
    return { state: 'unknown', reason: blocker };
  }
  return { state: 'blocked', reason: blocker };
}

async function checkOpenMergeCard(card: SupervisorCard, forge: CardForgeServices): Promise<CardOpenCheck> {
  const input = mergePrCardInputSchema.safeParse(card.payload);
  if (!input.success) return { state: 'unknown' };
  const projectForge = await forge.resolveProjectForge().catch(() => null);
  const resolved = resolveMergeDriverFromForge(projectForge);
  if (!resolved.ok) return { state: 'unknown' };
  const pr = card.pr ?? resolveInputPrIdentity(input.data, projectForge!.remote);
  if (!pr) return { state: 'unknown' };
  const readiness = await readMergeReadiness(resolved, pr, input.data);
  switch (readiness.state) {
    case 'ready': return { state: 'ok' };
    case 'blocked': return { state: 'blocked', reason: readiness.reason };
    case 'merged':
    case 'unknown': return { state: 'unknown' };
  }
}

/** Why a new card needs more from the agent (`.ai/specs/2026-12-22-decision-cards.md` §1). */
function missingBrief(input: MergePrCardInput): string | undefined {
  const missing = [
    ...(input.brief ? [] : ['`brief`, at least `{ "summary": "<one sentence>", "verified": [{ "how": "<how you checked it>" }] }`']),
    ...(input.expectedHeadSha ? [] : ['`expectedHeadSha`, the full commit SHA of the PR head that the brief describes']),
  ];
  return missing.length > 0 ? `A merge_pr card needs ${missing.join(' and ')}.` : undefined;
}

function pullRequestView(input: MergePrCardInput, pr: CardPullRequestIdentity): NonNullable<CardUiDescriptor['view']> {
  const props: PullRequestCardViewProps = {
    pr,
    ...defined({ expectedHeadSha: optionalSha(input.expectedHeadSha), brief: input.brief }),
  };
  return { id: 'pull-request', props };
}

export const mergePrCardKind: CardKindDefinition<MergePrCardInput, MergePrCardSubmit> = {
  kind: 'merge_pr',
  sweep: prCardSweep,
  authority: 'operator',
  allowBlocking: true,
  allowNonBlocking: true,
  allowedNotify: ['never', 'while-open', 'always'],
  defaultBlocking: false,
  defaultNotify: 'while-open',
  inputSchema: mergePrCardInputSchema,
  submitSchema: mergePrCardSubmitSchema,

  async checkCreate(input: MergePrCardInput, ctx: CardCreateContext) {
    const missing = missingBrief(input);
    if (missing) return { ok: false, code: 'brief_required', message: missing };
    const projectForge = await ctx.services?.forge?.resolveProjectForge() ?? null;
    const resolved = resolveMergeDriverFromForge(projectForge);
    if (!resolved.ok) {
      return { ok: false, code: 'unsupported_forge', message: resolved.reason };
    }
    const pr = resolveInputPrIdentity(input, projectForge!.remote);
    if (!pr) {
      return { ok: false, code: 'invalid_request', message: 'Could not resolve a pull request target.' };
    }
    const readiness = await readMergeReadiness(resolved, pr, input);
    switch (readiness.state) {
      case 'ready': return { ok: true };
      case 'merged': return { ok: false, code: 'pr_not_mergeable', message: `PR #${pr.number} is already merged.` };
      case 'blocked': return { ok: false, code: 'pr_not_mergeable', message: `PR #${pr.number} cannot merge now: ${readiness.reason}` };
      case 'unknown': return { ok: false, code: 'unavailable', message: `Could not read PR #${pr.number}: ${readiness.reason}` };
    }
  },

  checkOpen(card: SupervisorCard, ctx) {
    return checkOpenMergeCard(card, ctx.forge);
  },

  async extractPr(input: MergePrCardInput, ctx: CardCreateContext) {
    const direct = cardPullRequestFromRecord(input);
    if (direct) return direct;
    const projectForge = await ctx.services?.forge?.resolveProjectForge().catch(() => null);
    return resolveInputPrIdentity(input, projectForge?.remote);
  },

  describeUi(input: MergePrCardInput, ctx: CardUiContext): CardUiDescriptor {
    const willContinue = ctx.card.notify === 'always' && SETTLED_CONTINUABLE_STATUSES.has(ctx.run.status);
    const pr = ctx.card.pr ?? cardPullRequestFromRecord(input);
    return {
      ...(pr ? { view: pullRequestView(input, pr) } : {}),
      fields: buildMergePrFields(input, ctx),
      tabLabel: 'Merge PR',
      advancedLabel: 'Merge target',
      submitLabel: willContinue ? 'Merge & continue' : 'Merge',
      dismissLabel: 'Dismiss',
    };
  },

  async resolveEffectiveTarget(input: MergePrCardInput, submit: MergePrCardSubmit, ctx?: CardCreateContext) {
    return resolveMergePrTarget(input, submit, ctx);
  },

  async execute(ctx: CardExecuteContext<MergePrCardInput, MergePrCardSubmit>): Promise<CardExecutionResult> {
    if (ctx.actor.kind !== 'operator') {
      throw new CardSubmitRefusalError('denied_scope', 'Only an operator can submit merge_pr cards.', { mutated: false });
    }
    const forgeServices = ctx.services?.forge;
    if (!forgeServices) {
      throw new CardSubmitRefusalError('unsupported_forge', 'Forge service is unavailable.', { mutated: false });
    }
    const resolved = resolveMergeDriverFromForge(await forgeServices.resolveProjectForge());
    if (!resolved.ok) {
      throw new CardSubmitRefusalError('unsupported_forge', resolved.reason, { mutated: false });
    }

    const target = parseEffectiveTarget(ctx.effectiveTarget)
      ?? await resolveMergePrTarget(ctx.input, ctx.submit, {
        run: ctx.run ?? { id: ctx.runId },
        services: ctx.services,
      });
    if (!target) {
      throw new CardSubmitRefusalError('invalid_request', 'Could not resolve a pull request target.', { mutated: false });
    }
    assertMergeTargetGuards(target, resolved.repository, ctx.run?.branch);
    if (!target.expectedHeadRef) {
      // The branch read at submit failed: without it the local-head pin cannot apply.
      throw new CardSubmitRefusalError('merge_unavailable', `Could not read the branch of PR #${target.number}; try Merge again.`, { mutated: false });
    }

    const live = await resolveLiveMergeState(resolved, target, ctx.canProceed);
    if ('alreadyMerged' in live) return live.alreadyMerged;

    const selection = selectMergeStrategy(resolved.driver, live.state, {
      requirePassingChecks: target.requirePassingChecks,
    });
    if (!selection.ok) {
      throw new CardSubmitRefusalError('unsupported_forge', selection.reason, { mutated: false });
    }
    const blocker = mergeBlocker(live.state, {
      requirePassingChecks: target.requirePassingChecks,
      preferredMethod: target.method,
      strategy: selection.strategy,
    });
    if (blocker) {
      throw new CardSubmitRefusalError('merge_blocked', blocker, { mutated: false });
    }
    if (ctx.canProceed && !ctx.canProceed()) {
      throw new CardSubmitRefusalError('incompatible_state', 'Card submission was cancelled before merging.', { mutated: false });
    }

    return executeMergeStrategy(resolved, target, live.state, selection.strategy, ctx.canProceed);
  },

  async reconcileSubmitting(card: SupervisorCard, ctx?: CardReconcileContext): Promise<CardReconcileOutcome> {
    const target = parseEffectiveTarget(card.effectiveTarget);
    const identity = target?.pr ?? card.pr ?? cardPullRequestFromRecord(card.payload);
    if (!identity) {
      return {
        state: 'open',
        note: 'Merge submission was interrupted and no pull request target was recorded. Verify the PR on the forge before retrying.',
      };
    }
    const targetUrl = target?.url ?? pullRequestWebUrl(identity);
    const forgeServices = ctx?.services?.forge;
    if (forgeServices) {
      const liveOutcome = await reconcileViaLiveState(forgeServices, identity, targetUrl, {
        ...(target?.expectedHeadRef ? { expectedHeadRef: target.expectedHeadRef } : {}),
        ...(target?.expectedHeadSha ? { expectedHeadSha: target.expectedHeadSha } : {}),
      });
      if (liveOutcome) return liveOutcome;
      const batchOutcome = await reconcileViaBatchLookup(forgeServices, identity, targetUrl);
      if (batchOutcome) return batchOutcome;
    }
    return {
      state: 'open',
      note: `Could not confirm whether PR #${identity.number} merged after interruption. Verify the PR on the forge before retrying.`,
    };
  },
};
