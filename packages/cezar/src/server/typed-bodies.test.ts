import type { AutomationsAppType, HostsAppType, ReportsAppType, WebhooksAppType } from '@open-mercato/cezar-api-client';
import type { reportsQuerySchema } from '@open-mercato/cezar-contract/reports';
import type { artifactParamsSchema } from '@open-mercato/cezar-contract/artifacts';
import type { taskWaitHttpRequestSchema } from '@open-mercato/cezar-contract/task-wait';
import type { ExtractSchema } from 'hono/types';
import { describe, expect, it } from 'vitest';
import { archiveFinishedRequestSchema, createRunInputSchema, pinRunInputSchema } from '@open-mercato/cezar-contract/runs';
import { cardDismissRequestSchema, cardSubmitRequestSchema, runCardParamSchema } from '@open-mercato/cezar-contract/cards';
import { permissionDecisionSchema } from '@open-mercato/cezar-contract/permissions';
import { setWorkspaceUiStateInputSchema } from '@open-mercato/cezar-contract/workspace';
import type { z } from 'zod';
import type { AppType } from './app-type.ts';

/**
 * Every mutating route must reach `AppType` WITH its request body typed.
 *
 * This exists because the failure mode is silent. Hono accumulates route types only through the
 * chained builder, and when a handler's validator has a type it cannot resolve — a generically
 * derived schema, say — it does not error: it drops the route from the schema entirely. Both
 * ui-state PUTs disappeared from `AppType` that way while the server still served them, the
 * cockpit still called them, and every runtime test still passed. Nothing but a check like this
 * one notices.
 *
 * These are compile-time assertions; `tsc --noEmit -p tsconfig.test.json` (npm run typecheck) is
 * what enforces them. The `it()` at the bottom is only so the file also reports as a test.
 */
describe('every mutating route carries a typed body into AppType', () => {
  type Schema = ExtractSchema<AppType>;
  type AutomationsSchema = ExtractSchema<AutomationsAppType>;
  type HostsSchema = ExtractSchema<HostsAppType>;
  type ReportsSchema = ExtractSchema<ReportsAppType>;
  type WebhooksSchema = ExtractSchema<WebhooksAppType>;

  /** True when `Path` answers `Method` and that method declares a JSON body. */
  type HasTypedBody<Path extends keyof Schema, Method extends PropertyKey> = Schema[Path] extends Record<
    Method,
    { input: { json: unknown } }
  >
    ? true
    : false;
  type HasAutomationsTypedBody<Path extends keyof AutomationsSchema, Method extends PropertyKey> = AutomationsSchema[Path] extends Record<
    Method,
    { input: { json: unknown } }
  >
    ? true
    : false;

  type Assert<T extends true> = T;
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

  type _ReportsQuery = Assert<Mutual<keyof z.input<typeof reportsQuerySchema>, keyof ReportsSchema['/api/v1/reports']['$get']['input']['query']>>;

  type _ArtifactMetadataParams = Assert<Mutual<z.infer<typeof artifactParamsSchema>, Schema['/api/v1/runs/:id/artifacts/:artifactId/metadata']['$get']['input']['param']>>;

  // Project-scoped routes are asserted on their unscoped spelling; the `/api/v1/p/:projectId`
  // mount is the same sub-app, so it stands or falls with this one.
  type _Checks = [
    Assert<HasTypedBody<'/api/v1/workspace/run-events', '$post'>>,
    Assert<HasTypedBody<'/api/v1/workspace/run-event-batches', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs', '$post'>>,
    Assert<HasTypedBody<'/api/v1/plan', '$post'>>,
    Assert<HasTypedBody<'/api/v1/projects', '$post'>>,
    Assert<HasTypedBody<'/api/v1/projects/checkout', '$post'>>,
    Assert<HasTypedBody<'/api/v1/projects/create', '$post'>>,
    Assert<HasTypedBody<'/api/v1/projects/:projectId', '$patch'>>,
    Assert<HasTypedBody<'/api/v1/workspace/agent-profiles', '$post'>>,
    Assert<HasTypedBody<'/api/v1/workspace/agent-profiles/:id', '$patch'>>,
    Assert<HasTypedBody<'/api/v1/workspace/agent-profiles/selection', '$put'>>,
    Assert<HasTypedBody<'/api/v1/workflows', '$post'>>,
    Assert<HasTypedBody<'/api/v1/workflows/parse', '$post'>>,
    Assert<HasTypedBody<'/api/v1/worktrees/reclaim', '$post'>>,
    Assert<HasTypedBody<'/api/v1/repo/branch', '$post'>>,
    Assert<HasTypedBody<'/api/v1/repo/branches/delete', '$post'>>,
    Assert<HasTypedBody<'/api/v1/repo/pull', '$post'>>,
    Assert<HasTypedBody<'/api/v1/providers/connect', '$post'>>,
    Assert<HasTypedBody<'/api/v1/providers/sign-in/start', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runner-install/:runner', '$post'>>,
    Assert<HasTypedBody<'/api/v1/providers/sign-in/:id/redirect', '$post'>>,
    Assert<HasTypedBody<'/api/v1/providers/:provider/enabled', '$put'>>,
    Assert<HasTypedBody<'/api/v1/providers/:provider/retry', '$post'>>,
    Assert<HasTypedBody<'/api/v1/github/prs/:number/merge', '$post'>>,
    Assert<HasTypedBody<'/api/v1/agent-config/:id', '$put'>>,
    Assert<HasTypedBody<'/api/v1/session-context', '$put'>>,
    Assert<HasTypedBody<'/api/v1/session-context/preview', '$post'>>,
    Assert<HasTypedBody<'/api/v1/config', '$put'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id', '$patch'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/archive', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/pin', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/archive-finished', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/wait', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/continue', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/messages', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/permissions', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/cards/:cardId/submit', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/cards/:cardId/dismiss', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/open-in', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/git/commit', '$post'>>,
    Assert<HasTypedBody<'/api/v1/runs/:id/queued-messages/:msgId', '$patch'>>,
    Assert<HasTypedBody<'/api/v1/ui-state', '$put'>>,
    Assert<HasTypedBody<'/api/v1/workspace/config', '$put'>>,
    Assert<HasTypedBody<'/api/v1/workspace/ui-state', '$put'>>,
  ];

  type _PermissionInput = Assert<Mutual<z.infer<typeof permissionDecisionSchema>, Schema['/api/v1/runs/:id/permissions']['$post']['input']['json']>>;
  type _CardSubmitInput = Assert<Mutual<z.input<typeof cardSubmitRequestSchema>, Schema['/api/v1/runs/:id/cards/:cardId/submit']['$post']['input']['json']>>;
  type _CardDismissInput = Assert<Mutual<z.input<typeof cardDismissRequestSchema>, Schema['/api/v1/runs/:id/cards/:cardId/dismiss']['$post']['input']['json']>>;
  type _CardSubmitParams = Assert<Mutual<z.infer<typeof runCardParamSchema>, Schema['/api/v1/runs/:id/cards/:cardId/submit']['$post']['input']['param']>>;
  type _CardDismissParams = Assert<Mutual<z.infer<typeof runCardParamSchema>, Schema['/api/v1/runs/:id/cards/:cardId/dismiss']['$post']['input']['param']>>;

  type WorkspaceUiStatePutBody = Schema['/api/v1/workspace/ui-state']['$put']['input']['json'];
  type _WorkspaceUiStateInputCheck = Assert<
    Mutual<z.infer<typeof setWorkspaceUiStateInputSchema>, WorkspaceUiStatePutBody>
  >;

  type _CreateRunInputChecks = [
    Assert<Mutual<z.input<typeof createRunInputSchema>, Schema['/api/v1/runs']['$post']['input']['json']>>,
    Assert<Mutual<z.input<typeof createRunInputSchema>, Schema['/api/v1/p/:projectId/runs']['$post']['input']['json']>>,
  ];

  type _PinInputChecks = [
    Assert<Mutual<z.infer<typeof pinRunInputSchema>, Schema['/api/v1/runs/:id/pin']['$post']['input']['json']>>,
    Assert<Mutual<z.infer<typeof pinRunInputSchema>, Schema['/api/v1/p/:projectId/runs/:id/pin']['$post']['input']['json']>>,
  ];

  type _ArchiveFinishedInputChecks = [
    Assert<Mutual<z.infer<typeof archiveFinishedRequestSchema>, Schema['/api/v1/runs/archive-finished']['$post']['input']['json']>>,
    Assert<Mutual<z.infer<typeof archiveFinishedRequestSchema>, Schema['/api/v1/p/:projectId/runs/archive-finished']['$post']['input']['json']>>,
  ];

  type _RunsWaitInputChecks = [
    Assert<Mutual<z.input<typeof taskWaitHttpRequestSchema>, Schema['/api/v1/runs/wait']['$post']['input']['json']>>,
    Assert<Mutual<z.input<typeof taskWaitHttpRequestSchema>, Schema['/api/v1/p/:projectId/runs/wait']['$post']['input']['json']>>,
  ];

  /** Same idea for the routes that validate a path param or the query string. */
  type HasTypedInput<
    Path extends keyof Schema,
    Method extends PropertyKey,
    Target extends 'param' | 'query',
  > = Schema[Path] extends Record<Method, { input: Record<Target, unknown> }> ? true : false;

  type _InputChecks = [
    Assert<HasTypedInput<'/api/v1/runs/:id/pin', '$post', 'param'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/permissions', '$post', 'param'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/cards/:cardId/submit', '$post', 'param'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/cards/:cardId/dismiss', '$post', 'param'>>,
    Assert<HasTypedInput<'/api/v1/providers/:provider/enabled', '$put', 'param'>>,
    Assert<HasTypedInput<'/api/v1/providers/:provider/retry', '$post', 'param'>>,
    Assert<HasTypedInput<'/api/v1/worktrees/:runId/reclaim', '$post', 'param'>>,
    Assert<HasTypedInput<'/api/v1/github/prs/:number/merge', '$post', 'param'>>,
    Assert<HasTypedInput<'/api/v1/github/prs/:number/merge-state', '$get', 'param'>>,
    Assert<HasTypedInput<'/api/v1/models', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/providers/status', '$get', 'query'>>,
    // The reads the cockpit's typed client needs a `query` argument for. `hc` offers one only
    // for keys a validator declares, so a route that reverted to `c.req.query('x')` would fail
    // here — and would otherwise fail nowhere, since the handler keeps working either way.
    Assert<HasTypedInput<'/api/v1/fs/browse', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/files', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github/checks', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github/comment-counts', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github/search', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github/comments/:kind/:number', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github/prs/:number/merge-state', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github/prs/:number/changes', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/github/prs/:number/changes', '$get', 'param'>>,
    Assert<HasTypedInput<'/api/v1/repo/commit/:sha', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/repo/files', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/repo/commit/:sha/file', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/repo/commit/:sha/file', '$get', 'param'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/commit/:sha/file', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/commit/:sha/file', '$get', 'param'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/result', '$get', 'query'>>,
    Assert<HasTypedInput<'/api/v1/runs/:id/result', '$get', 'param'>>,
    Assert<HasTypedInput<'/api/v1/workspace/activity', '$get', 'query'>>,
  ];

  // Automations routes are typed via `AutomationsAppType`, outside `AppType` (hearsay-tools/squawk#4441).
  type HasAutomationsTypedInput<
    Path extends keyof AutomationsSchema,
    Method extends PropertyKey,
    Target extends 'param' | 'query',
  > = AutomationsSchema[Path] extends Record<Method, { input: Record<Target, unknown> }> ? true : false;

  type _AutomationsChecks = [
    Assert<HasAutomationsTypedBody<'/api/v1/automations', '$post'>>,
    Assert<HasAutomationsTypedBody<'/api/v1/p/:projectId/automations', '$post'>>,
    Assert<HasAutomationsTypedBody<'/api/v1/automations/:id', '$put'>>,
    Assert<HasAutomationsTypedBody<'/api/v1/p/:projectId/automations/:id', '$put'>>,
    Assert<HasAutomationsTypedBody<'/api/v1/automations/:id/check', '$post'>>,
    Assert<HasAutomationsTypedBody<'/api/v1/p/:projectId/automations/:id/check', '$post'>>,
    Assert<HasAutomationsTypedInput<'/api/v1/automation-log', '$get', 'query'>>,
    Assert<HasAutomationsTypedInput<'/api/v1/p/:projectId/automation-log', '$get', 'query'>>,
  ];

  // Hosts routes are typed via `HostsAppType`, outside `AppType` (hearsay-tools/squawk#4537).
  type HasHostsTypedBody<Path extends keyof HostsSchema, Method extends PropertyKey> = HostsSchema[Path] extends Record<
    Method,
    { input: { json: unknown } }
  >
    ? true
    : false;
  type HasHostsTypedInput<
    Path extends keyof HostsSchema,
    Method extends PropertyKey,
    Target extends 'param' | 'query',
  > = HostsSchema[Path] extends Record<Method, { input: Record<Target, unknown> }> ? true : false;

  type _HostsChecks = [
    Assert<HasHostsTypedBody<'/api/v1/hosts', '$post'>>,
    Assert<HasHostsTypedBody<'/api/v1/hosts/:id', '$patch'>>,
    Assert<HasHostsTypedInput<'/api/v1/hosts/:id', '$patch', 'param'>>,
    Assert<HasHostsTypedInput<'/api/v1/hosts/:id', '$delete', 'param'>>,
  ];

  // Webhooks routes are typed via `WebhooksAppType`, outside `AppType` (hearsay-tools/squawk#4569).
  type HasWebhooksTypedBody<Path extends keyof WebhooksSchema, Method extends PropertyKey> = WebhooksSchema[Path] extends Record<
    Method,
    { input: { json: unknown } }
  >
    ? true
    : false;
  type HasWebhooksTypedInput<
    Path extends keyof WebhooksSchema,
    Method extends PropertyKey,
    Target extends 'param' | 'query',
  > = WebhooksSchema[Path] extends Record<Method, { input: Record<Target, unknown> }> ? true : false;

  type _WebhooksChecks = [
    Assert<HasWebhooksTypedBody<'/api/v1/agent-webhooks/:webhook', '$post'>>,
    Assert<HasWebhooksTypedBody<'/api/v1/p/:projectId/agent-webhooks/:webhook', '$post'>>,
    Assert<HasWebhooksTypedBody<'/api/v1/projects/:projectId/webhooks', '$post'>>,
    Assert<HasWebhooksTypedBody<'/api/v1/projects/:projectId/webhooks/:webhookId', '$patch'>>,
    Assert<HasWebhooksTypedInput<'/api/v1/projects/:projectId/webhooks/:webhookId', '$delete', 'param'>>,
    Assert<HasWebhooksTypedInput<'/api/v1/projects/:projectId/webhooks/:webhookId/test', '$post', 'param'>>,
  ];

  it('is enforced by tsc, not at runtime', () => {
    // A guard that can only pass would be worse than none: this pins the helper itself, so a
    // `HasTypedBody` that degenerated to `true` for everything fails here.
    type Unmutating = HasTypedBody<'/api/v1/health', '$post'>;
    const neverTyped: Unmutating = false;
    expect(neverTyped).toBe(false);
  });
});
