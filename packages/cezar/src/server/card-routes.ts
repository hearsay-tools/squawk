import { Hono, type Context } from 'hono';
import {
  dismissCardRequestSchema,
  submitCardRequestSchema,
} from '@open-mercato/cezar-contract/cards';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import { CardActionError } from '../workflows/run/card-controller.ts';
import type { ProjectContext } from './project-context.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { executeCardDismiss, executeCardSubmit, type CardExecutionDeps } from './task-operations.ts';
import { UNREADABLE_RUN_ERROR } from './task-projections.ts';
import { jsonZodValidator } from './validators.ts';

export type CardRouteDeps = CardExecutionDeps;

function requireOperatorCardRun(c: Context<ProjectApiEnv>, id: string): ProjectContext {
  const project = c.get('project');
  if (!project.store.getRun(id)) {
    if (project.store.isUnreadable(id)) {
      throw new CardActionError(409, 'unreadable_run', UNREADABLE_RUN_ERROR);
    }
    throw new CardActionError(404, 'run_not_found', 'not found');
  }
  return project;
}

async function runOperatorCardAction<T>(
  c: Context<ProjectApiEnv>,
  action: (project: ProjectContext, id: string, cardId: string) => Promise<T>,
) {
  const id = c.req.param('id')!;
  const cardId = c.req.param('cardId')!;
  try {
    const project = requireOperatorCardRun(c, id);
    return c.json(await action(project, id, cardId), 200);
  } catch (error) {
    if (error instanceof CardActionError) {
      return c.json({ code: error.code, error: error.message }, error.status);
    }
    throw error;
  }
}

export function createCardRoutes(deps?: CardRouteDeps) {
  return new Hono<ProjectApiEnv>()
    .post('/runs/:id/cards/:cardId/submit', jsonZodValidator(submitCardRequestSchema, { absent: {}, malformed: null }), (c) =>
      runOperatorCardAction(c, (project, id, cardId) => executeCardSubmit(project, id, cardId, c.req.valid('json').values, OPERATOR_ACTOR, deps)))
    .post('/runs/:id/cards/:cardId/dismiss', jsonZodValidator(dismissCardRequestSchema, { absent: {}, malformed: null }), (c) =>
      runOperatorCardAction(c, (project, id, cardId) => executeCardDismiss(project, id, cardId, OPERATOR_ACTOR)));
}
