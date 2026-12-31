import { Hono } from 'hono';
import { z } from 'zod';
import {
  CHECKS_MAX,
  type ForgeSyncState,
  githubCommentCountsQuerySchema,
  githubItemParamsSchema,
  githubListQuerySchema,
  githubSearchQuerySchema,
  REFERENCE_STATUS_MAX,
} from '@open-mercato/cezar-contract/github';
import {
  githubChecksQuerySchema,
  githubRefsQuerySchema,
  mergeBodySchema,
  mergeNumberParams,
  prChangesParams,
  prChangesQuery,
} from '@open-mercato/cezar-contract/github-requests';
import { refreshQuery } from '@open-mercato/cezar-contract/query-requests';
import type { ReviewThreadsCardInput } from '@open-mercato/cezar-contract/review-threads';
import { ForgePrNotFoundError, ForgeRateLimitedError } from '../core/forge-registry.ts';
import { pullRequestHost } from '../runs/pull-requests.ts';
import { cardThreadsInput, isForgeOfPullRequest, readCardThreads, type CardThreadsRead } from './card-threads.ts';
import { CachedForgeClient, observeForgeSync } from './forge-cache-client.ts';
import { readForgePrFacts, type ForgePrFactsRead } from './forge-pr-facts.ts';
import { pullRequestRefStatuses } from './forge-pr-states.ts';
import { hostedRepoHandle, isCurrentProjectForge, missingForgeAbility, NO_FORGE_REASON, projectForgeKey, type ProjectForge, type ProjectForgeResolver } from './project-forge.ts';
import type { ProjectApiEnv } from './server-types.ts';
import type { ProjectContext } from './project-context.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';

const commentsParams = z.object({
  kind: z.enum(['issue', 'pr']),
  number: z.coerce.number().int().positive(),
});

function parseRefNumbers(raw: string | undefined): number[] | null {
  const parts = (raw ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length > REFERENCE_STATUS_MAX) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n <= 0 || String(n) !== part) return null;
    numbers.push(n);
  }
  return numbers;
}

export interface ForgeRouteDeps {
  /** A project's forge for cockpit reads. */
  projectForge: ProjectForgeResolver;
  /** Safety-critical live forge resolver for mutations (`POST /github/prs/:number/merge`). */
  liveProjectForge?: ProjectForgeResolver | undefined;
}

async function readWithSync<T extends object>(run: () => Promise<T>): Promise<T & { sync?: ForgeSyncState | undefined }> {
  const { value, sync } = await observeForgeSync(run);
  return sync ? { ...value, sync } : value;
}

async function pullRequestFacts(forge: ProjectForge, number: number, refresh: boolean): Promise<ForgePrFactsRead> {
  if (forge.client instanceof CachedForgeClient) return forge.client.prFacts(number, { refresh });
  return { available: true, facts: await readForgePrFacts(forge, number) };
}

async function cardThreads(forge: ProjectForge, { pr, threads }: ReviewThreadsCardInput, refresh: boolean): Promise<CardThreadsRead> {
  if (!isForgeOfPullRequest(forge, pr)) return { available: false, reason: `This project is not ${pr.owner}/${pr.repo} on ${pullRequestHost(pr)}.` };
  const ids = threads.map(({ threadId }) => threadId);
  if (forge.client instanceof CachedForgeClient) return forge.client.cardThreads(pr.number, ids, { refresh });
  return readCardThreads(forge, pr.number, ids);
}

function refStatusRetryMs(err: ForgeRateLimitedError): number {
  return err.until !== undefined ? Math.max(1_000, err.until - Date.now()) : 5 * 60_000;
}

async function degradeRateLimit<T>(read: () => Promise<T>, onRateLimit: (err: ForgeRateLimitedError) => T): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) return onRateLimit(err);
    throw err;
  }
}

/** A fresh list names the repository as the forge does now, which can be newer than what the store
 *  learned when it opened (hearsay-tools/squawk#6283). It counts from the start of its read, so a
 *  list without a known start tells nothing. Nor does the list of a forge that cannot confirm a
 *  repository, whose projects are unscoped. The list is answered whatever happens here. */
async function readListedRepository<T extends { available: boolean; repo?: string | undefined }>(
  resolve: ProjectForgeResolver, { root, store }: Pick<ProjectContext, 'root' | 'store'>, forge: ProjectForge, signal: AbortSignal, read: () => Promise<T>,
): Promise<T & { sync?: ForgeSyncState | undefined }> {
  const askedAt = Date.now();
  let key: string | undefined;
  try { key = projectForgeKey(forge); } catch { /* The read itself reports an unreadable login. */ }
  const { value, sync, startedAt } = await observeForgeSync(read);
  const list = sync ? { ...value, sync } : value;
  const readAt = sync ? startedAt : askedAt;
  const [, owner, name] = /^([\w.-]+)\/([\w.-]+)$/.exec(value.repo ?? '') ?? [];
  if (!forge.client.discoverRepository || key === undefined || readAt === undefined || !value.available || !owner || !name || (sync && sync.status !== 'fresh')) return list;
  try {
    if (await isCurrentProjectForge(resolve, root, key) && !signal.aborted) {
      store.repoScope.confirmRepoHandle(hostedRepoHandle(forge, { owner, name }), readAt);
    }
  } catch { /* The next fresh list tries again. */ }
  return list;
}

const prNumberParam = paramZodValidator(mergeNumberParams, { message: 'invalid pull request number' });

/** A read whose answer needs no more than a reason when a rate limit stops it. */
const readOrUnavailable = <T extends object>(read: () => Promise<T>) => readWithSync<T | { available: false; reason: string }>(
  () => degradeRateLimit<T | { available: false; reason: string }>(read, (err) => ({ available: false, reason: err.message })),
);

/**
 * The forge routes behind the cockpit's PR views, dispatched through the project's matched forge
 * (spec 2026-11-28-forge-plugin-seam, decision 6). They stay in core so that no forge plugin needs
 * the GitHub feature; their `/github` URLs get a forge-neutral name in step 6 of the plugin core
 * roadmap (hearsay-tools/squawk#4478). Comments of a PR use the required project-client
 * call. Every other route uses an optional member and answers `available: false` in its own
 * shape when the project has no forge or its forge lacks the member, with two exceptions: merge
 * answers 409 with `{ error }`, and ref status falls back to the required `readPullRequest`.
 */
export function createForgeRoutes(deps: ForgeRouteDeps) {
  const { projectForge } = deps;
  const liveProjectForge = deps.liveProjectForge ?? projectForge;

  return new Hono<ProjectApiEnv>()
    .get(
      '/github',
      queryZodValidator(githubListQuerySchema),
      async (c) => {
        const forge = await projectForge(c.get('project').root);
        if (!forge?.client.list) return c.json({ available: false, reason: missingForgeAbility(forge, 'list issues and pull requests'), issues: [], prs: [] });
        const query = c.req.valid('query');
        const limit = Number.parseInt(query.limit ?? '', 10);
        return c.json(await readListedRepository(projectForge, c.get('project'), forge, c.req.raw.signal, () => degradeRateLimit(
          () => forge.client.list!({
            refresh: query.refresh === '1',
            limit: Number.isFinite(limit) ? limit : 30,
            issuesCursor: query.issuesCursor,
            prsCursor: query.prsCursor,
            issuesDone: query.issuesDone === '1',
            prsDone: query.prsDone === '1',
          }),
          (err) => ({ available: false, reason: err.message, issues: [], prs: [] }),
        )));
      },
    )
    .get('/github/comments/:kind/:number', queryZodValidator(refreshQuery), async (c) => {
      const parsed = commentsParams.safeParse({
        kind: c.req.param('kind'),
        number: c.req.param('number'),
      });
      if (!parsed.success) return c.json({ error: 'invalid kind or number' }, 400);
      const { kind: itemKind, number } = parsed.data;
      const options = { refresh: c.req.valid('query').refresh === '1' };
      const forge = await projectForge(c.get('project').root);
      if (!forge) return c.json({ available: false, reason: NO_FORGE_REASON, comments: [] });
      // A PR's comments are required of every forge; an issue's are optional.
      const read = itemKind === 'issue' ? forge.client.issueComments : forge.client.pullRequestComments;
      if (!read) return c.json({ available: false, reason: missingForgeAbility(forge, 'read issue comments'), comments: [] });
      return c.json(await readWithSync(() => degradeRateLimit(
        () => read.call(forge.client, number, options),
        (err) => ({ available: false, reason: err.message, comments: [] }),
      )));
    })
    .get(
      '/github/items/:kind/:number',
      paramZodValidator(githubItemParamsSchema, { message: 'invalid kind or number' }),
      queryZodValidator(refreshQuery),
      async (c) => {
        const { kind, number } = c.req.valid('param');
        const forge = await projectForge(c.get('project').root);
        if (!forge?.client.item) return c.json({ available: false as const, reason: missingForgeAbility(forge, 'read issues and pull requests') });
        return c.json(await readOrUnavailable(() => forge.client.item!(kind, number, { refresh: c.req.valid('query').refresh === '1' })));
      },
    )
    .get('/github/checks', queryZodValidator(githubChecksQuerySchema, { message: 'missing prs query' }), async (c) => {
      const raw = c.req.valid('query').prs;
      const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0 || parts.length > CHECKS_MAX) return c.json({ error: 'invalid prs query' }, 400);
      const numbers: number[] = [];
      for (const part of parts) {
        const n = Number(part);
        if (!Number.isInteger(n) || n <= 0 || String(n) !== part) return c.json({ error: 'invalid prs query' }, 400);
        numbers.push(n);
      }
      const forge = await projectForge(c.get('project').root);
      if (!forge?.client.checks) return c.json({ available: false as const, reason: missingForgeAbility(forge, 'read checks') });
      return c.json(await readOrUnavailable(() => forge.client.checks!(numbers, { refresh: c.req.valid('query').refresh === '1' })));
    })
    .get('/github/comment-counts', queryZodValidator(githubCommentCountsQuerySchema, { message: 'invalid comment-counts query' }), async (c) => {
      const { kind, numbers, refresh } = c.req.valid('query');
      const forge = await projectForge(c.get('project').root);
      if (!forge?.client.commentCounts) return c.json({ available: false as const, reason: missingForgeAbility(forge, 'count comments') });
      return c.json(await readOrUnavailable(() => forge.client.commentCounts!(kind, numbers.split(',').map(Number), { refresh: refresh === '1' })));
    })
    .get(
      '/github/search',
      queryZodValidator(
        githubSearchQuerySchema,
        { message: 'invalid search query' },
      ),
      async (c) => {
        const { kind, q, limit, refresh } = c.req.valid('query');
        const forge = await projectForge(c.get('project').root);
        if (!forge?.client.searchItems) return c.json({ available: false, reason: missingForgeAbility(forge, 'search issues and pull requests'), items: [] });
        return c.json(await readWithSync(() => degradeRateLimit(
          () => forge.client.searchItems!(kind, q, { ...(limit !== undefined && { limit }), ...(refresh && { refresh: true }) }),
          (err) => ({ available: false, reason: err.message, items: [] }),
        )));
      },
    )
    .get(
      '/github/ref-status',
      queryZodValidator(githubRefsQuerySchema),
      async (c) => {
        const { prs, issues, refresh } = c.req.valid('query');
        const parsedPrs = parseRefNumbers(prs);
        const parsedIssues = parseRefNumbers(issues);
        if (parsedPrs === null || parsedIssues === null) return c.json({ error: 'invalid ref-status query' }, 400);
        if (parsedPrs.length === 0 && parsedIssues.length === 0) {
          return c.json({ error: 'missing prs or issues query' }, 400);
        }
        const forge = await projectForge(c.get('project').root);
        if (!forge) return c.json({ available: false as const, reason: NO_FORGE_REASON, recheckAfterMs: null });
        // A forge without `refStatus` still shows PR state, read through `readPullRequest`.
        if (!forge.client.refStatus) return c.json(await pullRequestRefStatuses(forge, parsedPrs));
        return c.json(await readWithSync(() => degradeRateLimit(
          () => forge.client.refStatus!({ prs: parsedPrs, issues: parsedIssues }, { refresh: refresh === '1' }),
          (err) => ({ available: false as const, reason: err.message, recheckAfterMs: refStatusRetryMs(err) }),
        )));
      },
    )
    .get('/github/prs/:number/merge-state', prNumberParam, queryZodValidator(refreshQuery), async (c) => {
      const { number } = c.req.valid('param');
      const forge = await projectForge(c.get('project').root);
      if (!forge?.client.prMergeState) return c.json({ available: false as const, reason: missingForgeAbility(forge, 'read merge state') });
      return c.json(await readOrUnavailable(() => forge.client.prMergeState!(number, { refresh: c.req.valid('query').refresh === '1' })));
    })
    .get('/github/prs/:number/facts', prNumberParam, queryZodValidator(refreshQuery), async (c) => {
      const { number } = c.req.valid('param');
      const forge = await projectForge(c.get('project').root);
      if (!forge) return c.json({ available: false as const, reason: NO_FORGE_REASON });
      return c.json(await readOrUnavailable(() => pullRequestFacts(forge, number, c.req.valid('query').refresh === '1')));
    })
    /** The threads of one review-threads card. The card names them, so a caller reads no others. */
    .get('/runs/:id/cards/:cardId/threads', queryZodValidator(refreshQuery), async (c) => {
      const project = c.get('project');
      const input = cardThreadsInput(project.store.getRun(c.req.param('id'))?.cards?.find(({ id }) => id === c.req.param('cardId')));
      if (!input) return c.json({ error: 'not found' }, 404);
      const forge = await projectForge(project.root);
      if (!forge) return c.json({ available: false as const, reason: NO_FORGE_REASON });
      return c.json(await readOrUnavailable(() => cardThreads(forge, input, c.req.valid('query').refresh === '1')), 200);
    })
    .post(
      '/github/prs/:number/merge',
      prNumberParam,
      jsonZodValidator(() => mergeBodySchema, { message: 'invalid merge request' }),
      async (c) => {
        const { number } = c.req.valid('param');
        const body = c.req.valid('json');
        const forge = await liveProjectForge(c.get('project').root);
        if (!forge?.client.mergePR) return c.json({ error: missingForgeAbility(forge, 'merge pull requests') }, 409);
        const result = await forge.client.mergePR(number, body);
        if (result.merged) {
          return c.json(result);
        }
        return c.json(
          {
            error: result.error,
            ...(result.code ? { code: result.code } : {}),
            ...(result.current ? { current: result.current } : {}),
          },
          result.status,
        );
      },
    )
    .get(
      '/github/prs/:number/changes',
      paramZodValidator(prChangesParams, { message: 'invalid pull request number or refresh flag' }),
      queryZodValidator(prChangesQuery, { message: 'invalid pull request number or refresh flag' }),
      async (c) => {
        const { number } = c.req.valid('param');
        const forge = await projectForge(c.get('project').root);
        if (!forge?.client.prDiff) return c.json({ available: false as const, reason: missingForgeAbility(forge, 'show pull request changes') });
        try {
          return c.json(await readWithSync(() => forge.client.prDiff!(number, { refresh: c.req.valid('query').refresh === '1' })));
        } catch (err) {
          if (err instanceof ForgePrNotFoundError) return c.json({ error: err.message }, 404);
          if (err instanceof ForgeRateLimitedError) return c.json({ available: false as const, reason: err.message });
          throw err;
        }
      },
    );
}
