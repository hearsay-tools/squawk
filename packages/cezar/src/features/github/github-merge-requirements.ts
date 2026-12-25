import { ForgeRateLimitedError, z } from '@hearsay-tools/squawk/plugin';

/** Internal discovery result, shared by the panel and the fresh merge preflight. */
const requirementsSchema = z.object({
  readable: z.boolean(),
  requiredChecks: z.array(z.string()),
  requiredApprovingReviews: z.number().int().nonnegative().nullable().optional(),
  requiresThreadResolution: z.boolean().optional(),
  unresolvedThreads: z.number().int().nonnegative().nullable().optional(),
  allowedMergeMethods: z.array(z.enum(['merge', 'squash', 'rebase'])).optional(),
  requiresMergeQueue: z.boolean().optional(),
  isInMergeQueue: z.boolean().optional(),
  mergeQueueEvicted: z.boolean().optional(),
  queueStateUnknown: z.boolean().optional(),
  queueHeadSha: z.string().optional(),
  /** Set with `readable: false` when GitHub refused the read to a GitHub App that lacks this permission. */
  missingPermission: z.string().optional(),
});
export type GithubMergeRequirements = z.infer<typeof requirementsSchema>;

const ruleSchema = z.object({ type: z.string(), parameters: z.unknown().optional() });
const reviewRuleSchema = z.object({
  required_approving_review_count: z.number().int().nonnegative(),
  require_code_owner_review: z.boolean(),
  require_last_push_approval: z.boolean(),
  required_review_thread_resolution: z.boolean(),
  required_reviewers: z.array(z.object({ minimum_approvals: z.number().int().nonnegative() })).optional(),
  allowed_merge_methods: z.array(z.enum(['merge', 'squash', 'rebase'])).optional(),
});
const checkRuleSchema = z.object({
  required_status_checks: z.array(z.object({ context: z.string().min(1) })),
});
const branchSchema = z.object({
  protected: z.boolean(),
  protection: z.object({ enabled: z.boolean() }).optional(),
});
const protectionSchema = z.object({
  required_status_checks: z.object({
    contexts: z.array(z.string().min(1)).optional(),
    checks: z.array(z.object({ context: z.string().min(1) })).optional(),
  }).refine((value) => value.contexts !== undefined || value.checks !== undefined).nullish(),
  required_pull_request_reviews: z.object({
    required_approving_review_count: z.number().int().nonnegative(),
    require_code_owner_reviews: z.boolean(),
    require_last_push_approval: z.boolean(),
  }).nullish(),
  required_conversation_resolution: z.object({ enabled: z.boolean() }),
});
const queueTimelineItemSchema = z.object({
  __typename: z.string(),
  reason: z.string().nullish(),
});
const queueTimelineSchema = z.object({
  nodes: z.array(queueTimelineItemSchema.nullable()),
}).optional();
const threadsPageSchema = z.object({
  data: z.object({ repository: z.object({ pullRequest: z.object({
    headRefOid: z.string().min(1).optional(),
    isInMergeQueue: z.boolean().optional(),
    timelineItems: queueTimelineSchema,
    reviewThreads: z.object({
      nodes: z.array(z.object({ isResolved: z.boolean() })),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    }),
  }) }) }),
  // GraphQL can return partial data together with errors; it is not confirmation.
  errors: z.array(z.unknown()).max(0).optional(),
});
const queueStateSchema = z.object({
  data: z.object({ repository: z.object({ pullRequest: z.object({
    headRefOid: z.string().min(1),
    isInMergeQueue: z.boolean(),
    timelineItems: queueTimelineSchema,
  }) }) }),
  errors: z.array(z.unknown()).max(0).optional(),
});
const QUEUE_STATE_FIELDS = `headRefOid isInMergeQueue timelineItems(last:1,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,PULL_REQUEST_COMMIT,HEAD_REF_FORCE_PUSHED_EVENT]){nodes{__typename ...on RemovedFromMergeQueueEvent{reason}}}`;

function evictedFromQueue(isInMergeQueue: boolean | undefined, timelineItems: z.infer<typeof queueTimelineSchema>): boolean {
  if (isInMergeQueue === true) return false;
  const latest = timelineItems?.nodes.at(-1);
  return latest?.__typename === 'RemovedFromMergeQueueEvent' && latest.reason?.toUpperCase() !== 'MERGED';
}
type GithubRunner = (args: string[]) => Promise<string>;
type MergePolicyAcc = {
  checks: Set<string>;
  approvals: number;
  resolveThreads: boolean;
  methods: NonNullable<GithubMergeRequirements['allowedMergeMethods']>;
  requiresMergeQueue: boolean;
};

function legacyProtectionAbsent(branchState: z.infer<typeof branchSchema> | null): boolean {
  return branchState !== null && (
    branchState.protection?.enabled === false ||
    (!branchState.protected && branchState.protection?.enabled !== true)
  );
}

function applyRulesetPolicy(rules: z.infer<typeof ruleSchema>[], acc: MergePolicyAcc): void {
  for (const rule of rules) {
    if (rule.type === 'required_status_checks') {
      for (const check of checkRuleSchema.parse(rule.parameters).required_status_checks) acc.checks.add(check.context);
    } else if (rule.type === 'pull_request') {
      const review = reviewRuleSchema.parse(rule.parameters);
      acc.approvals = Math.max(acc.approvals, review.required_approving_review_count,
        review.require_code_owner_review || review.require_last_push_approval || review.required_reviewers?.some((group) => group.minimum_approvals > 0) ? 1 : 0);
      acc.resolveThreads ||= review.required_review_thread_resolution;
      const allowed = review.allowed_merge_methods;
      if (allowed) acc.methods = acc.methods.filter((method) => allowed.includes(method));
    } else if (rule.type === 'merge_queue') {
      acc.requiresMergeQueue = true;
    }
  }
}

function applyLegacyProtection(legacy: z.infer<typeof protectionSchema>, acc: MergePolicyAcc): void {
  for (const context of legacy.required_status_checks?.contexts ?? []) acc.checks.add(context);
  for (const check of legacy.required_status_checks?.checks ?? []) acc.checks.add(check.context);
  const review = legacy.required_pull_request_reviews;
  if (review) acc.approvals = Math.max(acc.approvals, review.required_approving_review_count,
    review.require_code_owner_reviews || review.require_last_push_approval ? 1 : 0);
  acc.resolveThreads ||= legacy.required_conversation_resolution.enabled;
}

type QueueReadFlags = {
  isInMergeQueue?: boolean;
  mergeQueueEvicted?: boolean;
  queueHeadSha?: string;
};

/** A capped/incomplete read stays unknown; outdated threads still require resolution. */
async function unresolvedThreads(
  run: GithubRunner,
  owner: string,
  repo: string,
  number: number,
  includeQueue: boolean,
): Promise<{ unresolved: number | null } & QueueReadFlags> {
  const queueField = includeQueue ? `${QUEUE_STATE_FIELDS} ` : '';
  const query = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String) {
    repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
      ${queueField}reviewThreads(first:100,after:$cursor) {
        nodes { isResolved } pageInfo { hasNextPage endCursor }
      }
    } }
  }`;
  let cursor: string | null = null;
  let isInMergeQueue: boolean | undefined;
  let mergeQueueEvicted: boolean | undefined;
  let queueHeadSha: string | undefined;
  const seen = new Set<string>();
  const queueFlags = (): QueueReadFlags => ({
    ...(isInMergeQueue !== undefined ? { isInMergeQueue } : {}),
    ...(mergeQueueEvicted ? { mergeQueueEvicted: true } : {}),
    ...(queueHeadSha ? { queueHeadSha } : {}),
  });
  try {
    for (let page = 0; page < 10; page++) {
      const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`];
      if (cursor !== null) args.push('-f', `cursor=${cursor}`);
      const pr = threadsPageSchema.parse(JSON.parse(await run(args))).data.repository.pullRequest;
      if (includeQueue && isInMergeQueue === undefined && pr.isInMergeQueue !== undefined && pr.headRefOid) {
        isInMergeQueue = pr.isInMergeQueue;
        mergeQueueEvicted = evictedFromQueue(pr.isInMergeQueue, pr.timelineItems);
        queueHeadSha = pr.headRefOid.toLowerCase();
      }
      const { nodes, pageInfo } = pr.reviewThreads;
      const open = nodes.filter((thread) => !thread.isResolved).length;
      if (open > 0) return { unresolved: open, ...queueFlags() };
      if (!pageInfo.hasNextPage) return { unresolved: 0, ...queueFlags() };
      if (!pageInfo.endCursor || seen.has(pageInfo.endCursor)) return { unresolved: null, ...queueFlags() };
      cursor = pageInfo.endCursor;
      seen.add(cursor);
    }
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) throw err;
    /* Read failures do not establish resolution. */
  }
  return { unresolved: null, ...queueFlags() };
}

async function readQueueMembership(
  run: GithubRunner,
  owner: string,
  repo: string,
  number: number,
): Promise<QueueReadFlags> {
  const query = `query($owner:String!,$repo:String!,$number:Int!) {
    repository(owner:$owner,name:$repo) { pullRequest(number:$number) { ${QUEUE_STATE_FIELDS} } }
  }`;
  try {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`];
    const pr = queueStateSchema.parse(JSON.parse(await run(args))).data.repository.pullRequest;
    const evicted = evictedFromQueue(pr.isInMergeQueue, pr.timelineItems);
    return {
      isInMergeQueue: pr.isInMergeQueue,
      queueHeadSha: pr.headRefOid.toLowerCase(),
      ...(evicted ? { mergeQueueEvicted: true } : {}),
    };
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) throw err;
    return {};
  }
}

/** GitHub's reply to an App that has the repository and not the permission. */
function refusedToApp(error: unknown): boolean {
  const { stderr, message } = (error ?? {}) as { stderr?: unknown; message?: unknown };
  return /Resource not accessible by integration/i.test(`${String(stderr)}\n${String(message)}`);
}

export async function fetchGithubMergeRequirements(
  run: GithubRunner,
  owner: string,
  repo: string,
  branch: string,
  number: number,
): Promise<GithubMergeRequirements> {
  const unknown: GithubMergeRequirements = { readable: false, requiredChecks: [] };
  let missingPermission: string | undefined;
  const base = `repos/${owner}/${repo}`;
  const branchPath = `${base}/branches/${encodeURIComponent(branch)}`;
  try {
    const [rulesOut, branchOut] = await Promise.all([
      run(['api', `${base}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, '--paginate', '--slurp']),
      run(['api', branchPath]).catch((err) => {
        if (err instanceof ForgeRateLimitedError) throw err;
        return null;
      }),
    ]);
    // Keep all pages, including an explicitly empty rules list. A failed rules read
    // never falls back to assuming legacy protection is the complete policy.
    const rules = z.array(z.array(ruleSchema)).min(1).parse(JSON.parse(rulesOut)).flat();
    const branchState = branchOut === null ? null : branchSchema.parse(JSON.parse(branchOut));
    // A protection-endpoint 404 can hide permissions. Only the branch's readable
    // legacy-disabled/unprotected metadata confirms absence, never that 404 alone.
    const legacy = legacyProtectionAbsent(branchState)
      ? null
      : protectionSchema.parse(JSON.parse(await run(['api', `${branchPath}/protection`]).catch((err) => {
        if (refusedToApp(err)) missingPermission = 'administration (read)';
        throw err;
      })));
    const acc: MergePolicyAcc = {
      checks: new Set<string>(),
      approvals: 0,
      resolveThreads: false,
      methods: ['merge', 'squash', 'rebase'],
      requiresMergeQueue: false,
    };
    applyRulesetPolicy(rules, acc);
    if (legacy) applyLegacyProtection(legacy, acc);
    const threadResult = acc.resolveThreads
      ? await unresolvedThreads(run, owner, repo, number, acc.requiresMergeQueue)
      : { unresolved: 0, ...(acc.requiresMergeQueue ? await readQueueMembership(run, owner, repo, number) : {}) };
    const queueStateUnknown = acc.requiresMergeQueue && (threadResult.isInMergeQueue === undefined || !threadResult.queueHeadSha);
    return {
      readable: true,
      requiredChecks: [...acc.checks],
      requiredApprovingReviews: acc.approvals,
      requiresThreadResolution: acc.resolveThreads,
      unresolvedThreads: threadResult.unresolved,
      allowedMergeMethods: acc.methods,
      ...(acc.requiresMergeQueue ? { requiresMergeQueue: true } : {}),
      ...(queueStateUnknown
        ? { queueStateUnknown: true }
        : {
            ...(threadResult.isInMergeQueue !== undefined ? { isInMergeQueue: threadResult.isInMergeQueue } : {}),
            ...(threadResult.mergeQueueEvicted ? { mergeQueueEvicted: true } : {}),
            ...(threadResult.queueHeadSha ? { queueHeadSha: threadResult.queueHeadSha } : {}),
          }),
    };
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) throw err;
    return missingPermission === undefined ? unknown : { ...unknown, missingPermission };
  }
}
