import type { Context } from 'hono';
import { Hono } from 'hono';
import { cardIdParamSchema, dismissCardRequestSchema, submitCardRequestSchema } from '@open-mercato/cezar-contract/cards';
import { delegationFailure } from '../core/delegation-error.ts';
import { authorizeTaskCardAction, isTaskActor, OPERATOR_ACTOR, type TaskCardAction } from '../core/task-actor-policy.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { jsonZodValidator, paramZodValidator } from './validators.ts';

function checkTaskCardAuthorization(c: Context<ProjectApiEnv>, id: string, cardId: string, action: TaskCardAction) {
  const actor = c.get('actor');
  if (!isTaskActor(actor)) return undefined;
  const project = c.get('project');
  try {
    const caller = c.get('caller')!;
    const actorRun = project.store.getRun(caller.runId);
    const target = project.store.getRun(id);
    const card = target?.cards?.find(entry => entry.id === cardId);
    authorizeTaskCardAction(caller, actorRun, target, project.id, card, action, runId => project.store.getRun(runId));
    return undefined;
  } catch (error) {
    return delegationFailure(error);
  }
}

/** Supervisor card submit/dismiss routes mounted under `createRunsRoutes`. */
export function createRunsCardRoutes() {
  return new Hono<ProjectApiEnv>()
    .post('/runs/:id/cards/:cardId/submit', paramZodValidator(cardIdParamSchema), jsonZodValidator(submitCardRequestSchema, { absent: {} }), async (c) => {
      const { id, cardId } = c.req.valid('param');
      const body = c.req.valid('json');
      const denied = checkTaskCardAuthorization(c, id, cardId, 'submit');
      if (denied) return c.json(denied.body, denied.status);
      const outcome = await c.get('project').manager.submitCard(id, cardId, body.values, c.get('actor') ?? OPERATOR_ACTOR, c.req.raw.signal);
      if (!outcome.ok) return c.json({ code: outcome.code, error: outcome.error }, outcome.status);
      return c.json({
        submitted: outcome.submitted,
        card: outcome.card,
        ...(outcome.resumed !== undefined ? { resumed: outcome.resumed } : {}),
        ...(outcome.resumeRefusal !== undefined ? { resumeRefusal: outcome.resumeRefusal } : {}),
      });
    })

    .post('/runs/:id/cards/:cardId/dismiss', paramZodValidator(cardIdParamSchema), jsonZodValidator(dismissCardRequestSchema, { absent: {} }), (c) => {
      const { id, cardId } = c.req.valid('param');
      c.req.valid('json');
      const denied = checkTaskCardAuthorization(c, id, cardId, 'dismiss');
      if (denied) return c.json(denied.body, denied.status);
      const outcome = c.get('project').manager.dismissCard(id, cardId, c.get('actor') ?? OPERATOR_ACTOR);
      if (!outcome.ok) return c.json({ code: outcome.code, error: outcome.error }, outcome.status);
      return c.json({ dismissed: outcome.dismissed, card: outcome.card });
    });
}
