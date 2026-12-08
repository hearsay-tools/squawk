import { Hono, type Context } from 'hono';
import {
  dismissCardRequestSchema,
  submitCardRequestSchema,
  type SubmitCardRequest,
} from '@open-mercato/cezar-contract/cards';
import {
  authorizeTaskCardAction,
  authorizeTaskCardTarget,
  isTaskActor,
  OPERATOR_ACTOR,
} from '../core/task-actor-policy.ts';
import { CardActionError } from '../workflows/run/card-controller.ts';
import { createCoreCardForgeServices } from '../workflows/run/card-forge.ts';
import type { ProjectForgeResolver } from './project-forge.ts';
import { taskFailure, UNREADABLE_RUN_ERROR } from './runs-routes-helpers.ts';
import type { ProjectApiEnv, ProviderStatusBundle } from './server-types.ts';
import { jsonZodValidator } from './validators.ts';

function cardActionFailure(c: Context<ProjectApiEnv>, error: unknown) {
  if (error instanceof CardActionError) {
    return c.json({ code: error.code, error: error.message }, error.status);
  }
  return taskFailure(c, error);
}

function authorizeCardRoute(
  c: Context<ProjectApiEnv>,
  id: string,
  cardId: string,
  action: 'submit' | 'dismiss',
) {
  const project = c.get('project');
  const actor = c.get('actor') ?? OPERATOR_ACTOR;
  const target = project.store.getRun(id);
  if (isTaskActor(actor)) {
    const caller = c.get('caller')!;
    const actorRun = project.store.getRun(caller.runId);
    authorizeTaskCardTarget(caller, actorRun, target, project.id);
    const card = target!.cards?.find((entry) => entry.id === cardId);
    if (!card) throw new CardActionError(404, 'card_not_found', 'Card not found.');
    authorizeTaskCardAction(caller, actorRun, target, project.id, card, action);
    return { project, actor };
  }
  if (!target) {
    if (project.store.isUnreadable(id)) {
      throw new CardActionError(409, 'unreadable_run', UNREADABLE_RUN_ERROR);
    }
    throw new CardActionError(404, 'run_not_found', 'not found');
  }
  return { project, actor };
}

export interface CardRouteDeps {
  providerActionError?: ProviderStatusBundle['providerActionError'] | undefined;
  projectForge?: ProjectForgeResolver | undefined;
}

export async function handleCardSubmit(c: Context<ProjectApiEnv>, body: SubmitCardRequest, deps?: CardRouteDeps) {
  const id = c.req.param('id')!;
  const cardId = c.req.param('cardId')!;
  try {
    const { project, actor } = authorizeCardRoute(c, id, cardId, 'submit');
    const providerActionError = deps?.providerActionError;
    const checkProviders = providerActionError
      ? (required: readonly string[]) => providerActionError(required, { repoRoot: project.root })
      : undefined;
    const forge = deps?.projectForge
      ? createCoreCardForgeServices(project.root, deps.projectForge)
      : undefined;
    const opts = checkProviders || forge ? { ...(checkProviders ? { checkProviders } : {}), ...(forge ? { forge } : {}) } : undefined;
    const result = await project.manager.submitCard(id, cardId, body.values, actor, opts);
    return c.json(result, 200);
  } catch (error) {
    return cardActionFailure(c, error);
  }
}

export async function handleCardDismiss(c: Context<ProjectApiEnv>) {
  const id = c.req.param('id')!;
  const cardId = c.req.param('cardId')!;
  try {
    const { project, actor } = authorizeCardRoute(c, id, cardId, 'dismiss');
    const result = await project.manager.dismissCard(id, cardId, actor);
    return c.json(result, 200);
  } catch (error) {
    return cardActionFailure(c, error);
  }
}

export function createCardRoutes(deps?: CardRouteDeps) {
  return new Hono<ProjectApiEnv>()
    .post('/runs/:id/cards/:cardId/submit', jsonZodValidator(submitCardRequestSchema, { absent: {}, malformed: null }), (c) =>
      handleCardSubmit(c, c.req.valid('json'), deps))
    .post('/runs/:id/cards/:cardId/dismiss', jsonZodValidator(dismissCardRequestSchema, { absent: {}, malformed: null }), (c) =>
      handleCardDismiss(c));
}
