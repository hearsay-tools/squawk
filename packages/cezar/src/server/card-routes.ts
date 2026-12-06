import { Hono, type Context } from 'hono';
import {
  cardDismissRequestSchema,
  cardSubmitRequestSchema,
  runCardParamSchema,
  type CardDismissResponse,
  type CardSubmitResponse,
} from '@open-mercato/cezar-contract/cards';
import { authorizeTaskCardAction, isTaskActor, OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import type { Home } from '../home/home.ts';
import type { CardContinueOp, CardRouteResult } from '../workflows/run/card-controller.ts';
import type { ProjectContext } from './project-context.ts';
import { checkOperatorContinueGates, taskFailure } from './runs-routes-helpers.ts';
import type { ProjectApiEnv, ProviderStatusBundle } from './server-types.ts';
import { jsonZodValidator, paramZodValidator } from './validators.ts';

export interface CardRouteDeps {
  home: Home;
  providerActionError: ProviderStatusBundle['providerActionError'];
}

function operatorContinueOp(project: ProjectContext, deps: CardRouteDeps): CardContinueOp {
  return async (runId, text, cardId) => {
    const run = project.store.getRun(runId);
    if (!run || run.archived) return { ok: false, error: 'not found' };
    const gate = await checkOperatorContinueGates(project, run, {}, deps.home, deps.providerActionError);
    if ('status' in gate) return { ok: false, error: gate.body.error };
    const latest = project.store.getRun(runId);
    const card = cardId ? latest?.cards?.find((entry) => entry.id === cardId) : undefined;
    if (!latest || latest.archived || (cardId && card?.deliveryPending !== 'continue')) {
      return { ok: false, error: 'card delivery cleared' };
    }
    return project.manager.continueRun(runId, {
      text,
      runner: gate.untouched ? gate.target : undefined,
      ...(gate.untouched ? { originalRunner: gate.original } : {}),
    });
  };
}

function authorizeIfTaskActor(
  c: Context<ProjectApiEnv>,
  id: string,
  cardId: string,
  action: 'submit' | 'dismiss',
) {
  const actor = c.get('actor');
  if (!isTaskActor(actor)) return OPERATOR_ACTOR;
  const project = c.get('project');
  const caller = c.get('caller')!;
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  const card = target?.cards?.find((entry) => entry.id === cardId);
  authorizeTaskCardAction(caller, actorRun, target, project.id, card, action);
  return actor;
}

export async function handleCardSubmitRoute(
  c: Context<ProjectApiEnv>,
  id: string,
  cardId: string,
  values: Record<string, unknown> | undefined,
  deps: CardRouteDeps,
): Promise<{ status: 200; body: CardSubmitResponse } | { status: 400 | 401 | 403 | 404 | 409 | 503; body: Record<string, unknown> }> {
  const project = c.get('project');
  let actor;
  try {
    actor = authorizeIfTaskActor(c, id, cardId, 'submit');
  } catch (error) {
    const res = taskFailure(c, error);
    return { status: res.status as 400 | 401 | 403 | 409 | 503, body: (await res.json()) as Record<string, unknown> };
  }
  const continueOp = actor.kind === 'operator' ? operatorContinueOp(project, deps) : undefined;
  return await project.manager.submitCard(id, cardId, values, actor, continueOp);
}

export function handleCardDismissRoute(
  c: Context<ProjectApiEnv>,
  id: string,
  cardId: string,
): CardRouteResult<CardDismissResponse> | { failure: unknown } {
  const project = c.get('project');
  let actor;
  try {
    actor = authorizeIfTaskActor(c, id, cardId, 'dismiss');
  } catch (error) {
    return { failure: error };
  }
  return project.manager.dismissCard(id, cardId, actor);
}

export function createCardRoutes(deps: CardRouteDeps) {
  return new Hono<ProjectApiEnv>()
    .post(
      '/runs/:id/cards/:cardId/submit',
      paramZodValidator(runCardParamSchema),
      jsonZodValidator(cardSubmitRequestSchema, { absent: {} }),
      async (c) => {
        const { id, cardId } = c.req.valid('param');
        const { values } = c.req.valid('json');
        const result = await handleCardSubmitRoute(c, id, cardId, values, deps);
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, result.status);
      },
    )
    .post(
      '/runs/:id/cards/:cardId/dismiss',
      paramZodValidator(runCardParamSchema),
      jsonZodValidator(cardDismissRequestSchema, { absent: {} }),
      (c) => {
        const { id, cardId } = c.req.valid('param');
        const result = handleCardDismissRoute(c, id, cardId);
        if ('failure' in result) return taskFailure(c, result.failure);
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, result.status);
      },
    );
}
